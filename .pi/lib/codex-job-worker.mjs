import { actorWatchTool, executeActorWatch } from "./subagent-run-watch.mjs";
import { uploadedImages } from "./workspace-uploads.mjs";
import { spawn } from "node:child_process";
import { codexModelConfigArgs, codexServiceTierParams } from "./model-settings.mjs";
import { createHash } from "node:crypto";
import { createWriteStream, watch as watchFs } from "node:fs";
import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	capabilityResultNeedsDetail,
	createCapabilityGrant,
	executeGrantedCapability,
	formatCapabilityResultForModel,
	inspectCapabilityAuthorization,
} from "./host-capabilities.mjs";
import { compactCodexAuditEvent, describeCodexNotification, projectCodexActivityUpdate } from "./codex-activity.mjs";
import { configureCodexSqliteLogs } from "./codex-sqlite-logs.mjs";
import {
	getGitSnapshot,
	readCodexJob,
	readJson,
	releaseWriterLock,
	sanitizeCodexEnvironment,
	supersedePendingCodexRequests,
	updateJobFile,
	writeJsonAtomic,
} from "./codex-jobs.mjs";
import { codexPermissionConfigArguments, codexRuntimePolicy, projectTemporaryEnvironment, resolveExecutablePath, runCodexSandboxPreflight } from "./project-boundary.mjs";
import { resolveSystemRuntimePolicy } from "./security-policy.mjs";
import { CODEX_COLLABORATION_TOOL, collaborateWithCodexPeers, formatPeerMessage } from "./codex-collaboration.mjs";
import { CODEX_RUN_TOOL, listCodexExternalRuns, registerCodexExternalRun, releaseCodexResources, settleCodexExternalRun } from "./codex-resources.mjs";
import { createRuntimeMessage, registerCodexRuntimeJob, runtimeScopeOptions, RESEARCH_LEADER_ACTOR_ID, resolveResearchRuntime, settleRuntimeMessage } from "./research-runtime.mjs";

async function turnInput(cwd, text, paths) {
	const input = [{ type:"text", text }];
	if (paths?.length) {
		for (const image of await uploadedImages(cwd, paths))
			input.push({ type:"image", url:"data:" + image.mimeType + ";base64," + image.data });
	}
	return input;
}

function now() {
	return new Date().toISOString();
}

function delay(ms) {
	return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function parseArguments(argv) {
	const index = argv.indexOf("--job-dir");
	if (index < 0 || !argv[index + 1]) throw new Error("Usage: codex-job-worker.mjs --job-dir <path>");
	return argv[index + 1];
}

function sourceField(value, max, name) {
	const text = String(value ?? "").trim();
	if (text.length > max) throw new Error(`${name} exceeds ${max} characters. Rewrite the complete field in concise language.`);
	return text;
}

function diagnosticReceipt(value, max, reference) {
	const text = String(value ?? "").trim();
	if (!text || text.length <= max) return text;
	return `Diagnostic omitted from the job message because it is ${text.length} characters. Inspect ${reference}.`;
}

function diagnosticTail(value, max = 12_000) {
	const text = String(value ?? "");
	return text.length <= max ? text : text.slice(-max);
}

function fallbackStructuredResult(text, error, mode) {
	const sourceText = text || error || "Codex returned no structured final message.";
	if (mode === "advisor") {
		return {
			status: error ? "blocked" : "needs_clarification",
			shared_understanding: sourceText,
			points_of_agreement: [],
			candidate_explanations: [],
			questions_to_resolve: [],
			evidence: [],
			uncertainties: [error || "The final response did not parse as the required advisor schema."],
			working_synthesis: "No validated working synthesis was returned.",
			suggested_next_exchange: "Research Pi should inspect the job log and decide whether to resume the consultation.",
		};
	}
	return {
		outcome: error ? "blocked" : "partial",
		goal_satisfied: false,
		summary: sourceText,
		evidence: [],
		actions_taken: [],
		changed_files: [],
		checks: [],
		external_effects: [],
		uncertainties: [error || "The final response did not parse as the required executor schema."],
		remaining_work: ["Inspect the job log and determine whether the same Codex thread should resume."],
		recommended_next_step: "Research Pi should inspect the job log and decide whether to steer, resume, or rerun the delegation.",
	};
}

function normalizeExecutorResult(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return fallbackStructuredResult("", "Codex returned a non-object executor result.", "executor");
	const legacyStatus = String(value.status ?? "");
	let outcome = ["succeeded", "partial", "blocked", "failed"].includes(value.outcome)
		? value.outcome
		: legacyStatus === "completed"
			? value.goal_satisfied === true ? "succeeded" : "partial"
			: legacyStatus === "blocked"
				? "blocked"
				: legacyStatus === "inconclusive"
					? "partial"
					: "partial";
	let goalSatisfied = value.goal_satisfied === undefined ? outcome === "succeeded" : value.goal_satisfied === true;
	const rawWarnings = Array.isArray(value.unverified_edge_cases_and_warnings) ? value.unverified_edge_cases_and_warnings : [];
	const uncertainties = [...new Set([...(Array.isArray(value.uncertainties) ? value.uncertainties : []), ...rawWarnings])];
	if (outcome === "succeeded" && !goalSatisfied) {
		outcome = "partial";
		uncertainties.push("Normalized contradictory executor result: outcome=succeeded while goal_satisfied=false.");
	} else if (outcome !== "succeeded" && goalSatisfied) {
		goalSatisfied = false;
		uncertainties.push(`Normalized contradictory executor result: outcome=${outcome} while goal_satisfied=true.`);
	}
	const remainingWork = Array.isArray(value.remaining_work)
		? value.remaining_work
		: !goalSatisfied && value.recommended_next_step
			? [value.recommended_next_step]
			: [];
	if (remainingWork.length && goalSatisfied) {
		outcome = "partial";
		goalSatisfied = false;
	}
	const normalized = { ...value, outcome, goal_satisfied: goalSatisfied, uncertainties, remaining_work: remainingWork };
	delete normalized.status;
	return normalized;
}

function parseStructuredResult(text, error, mode) {
	const fallback = fallbackStructuredResult(text, error, mode);
	if (!text) return fallback;
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
		if (!fenced) return fallback;
		try {
			parsed = JSON.parse(fenced);
		} catch {
			return fallback;
		}
	}
	return mode === "advisor" ? parsed : normalizeExecutorResult(parsed);
}

function requestId(jobId, rpcId, method) {
	const suffix = createHash("sha256").update(`${rpcId}:${method}`).digest("hex").slice(0, 12);
	return `request-${jobId.slice(-8)}-${suffix}`;
}

function publicPendingRequest(record) {
	return {
		id: record.id,
		kind: record.kind,
		audience: record.audience,
		question: record.question,
		whyBlocking: record.whyBlocking,
		options: record.options,
		questions: record.questions,
		capability: record.capability,
		secret: record.secret,
		createdAt: record.createdAt,
	};
}

function hostCapabilityQuestion(request, input = {}) {
	if (request.kind === "host-command") {
		return [
			`Authorize host command in cwd=${request.cwd}.`,
			"The approval dialog shows the exact argv and suggested project prefix.",
		].join("\n");
	}
	if (request.kind === "ssh-target") {
		return `Authorize an SSH command on ${request.target}. The approval dialog shows the exact remote command.`;
	}
	if (request.kind === "external-read") return `Authorize external ${request.directory ? "directory" : "file"} read: ${request.target}`;
	return `Authorize project host script: ${request.target}. The approval dialog shows the exact arguments.`;
}

async function main() {
	const jobDir = parseArguments(process.argv.slice(2));
	const request = await readJson(join(jobDir, "request.json"));
	const outputSchema = await readJson(request.schemaPath);
	const { $schema: _schemaDialect, title: _schemaTitle, ...resultInputSchema } = outputSchema;
	const eventsStream = createWriteStream(join(jobDir, "events.jsonl"), { flags: "a", mode: 0o600 });
	const stderrStream = createWriteStream(join(jobDir, "stderr.log"), { flags: "a", mode: 0o600 });
	const rawEventTrace = process.env.PI_CODEX_TRACE === "1";
	const maxEventLogBytes = rawEventTrace ? 32 * 1024 * 1024 : 2 * 1024 * 1024;
	const maxStderrLogBytes = 2 * 1024 * 1024;
	let eventLogBytes = 0;
	let stderrLogBytes = 0;
	let eventLogCapped = false;
	let stderrLogCapped = false;
	let child;
	const stdoutDecoder = new StringDecoder("utf8");
	let stdoutBuffer = "";
	let stderrTail = "";
	let finalAgentText = "";
	let unphasedAgentText = "";
	let lastCommentaryText = "";
	let submittedResult = null;
	let lastError = "";
	let threadId = request.continuationThreadId ?? null;
	let activeTurnId = null;
	const ownedThreadIds = new Set(threadId ? [threadId] : []);
	const activeTurnsByThread = new Map();
	let cancellationRequested = false;
	let timedOut = false;
	let sideEffectStarted = false;
	let abortTriggered = false;
	let killEscalationTimer;
	let timeout;
	let commandTimer;
	let jobDirWatcher;
	let commandsDirWatcher;
	let processingCommands = false;
	let commandsDirty = false;
	let turnFinished = false;
	let activeCommandsPromise = Promise.resolve();
	let workerLeaseTimer;
	let workerLeaseUpdate = Promise.resolve();
	let notificationUpdateTimer;
	let lastNotificationFlushAt = 0;
	let pendingNotificationUpdate = null;
	let lastNotificationProgress = null;
	let currentObjectiveActivity = null;
	const activeObjectiveActivities = new Map();
	let rpcSequence = 1;
	let updateQueue = Promise.resolve();
	let resolveTurn;
	let rejectTurn;
	const pendingRpc = new Map();
	const pendingHumanResponses = new Map();
	const handledCommands = new Set();
	const hostCapabilityAbort = new AbortController();
	const workerIo = {
		appServerMessagesSeen: 0,
		deltaNotificationsSeen: 0,
		auditRecordsWritten: 0,
		progressUpdatesPersisted: 0,
		foreignMessagesIgnored: 0,
		// startCodexJob created job.json once before this worker started.
		jobStateWrites: 1,
	};
	const turnDone = new Promise((resolve, reject) => {
		resolveTurn = resolve;
		rejectTurn = reject;
	});
	// A process can fail during initialization before main() reaches the turn await.
	// Keep the deferred rejection observed until the normal control flow awaits it.
	void turnDone.catch(() => undefined);

	const messageIdentity = (message) => {
		const params = message?.params ?? {};
		return {
			thread: params.threadId ?? params.thread?.id ?? null,
			turn: params.turnId ?? params.turn?.id ?? null,
		};
	};

	const registerRootThread = (id) => {
		if (!id) return;
		threadId = id;
		ownedThreadIds.add(id);
	};

	const registerRootTurn = (id) => {
		if (!id || !threadId) return;
		activeTurnId = id;
		activeTurnsByThread.set(threadId, id);
	};

	const isOwnedServerRequest = (message) => {
		const identity = messageIdentity(message);
		if (!identity.thread || !ownedThreadIds.has(identity.thread) || !identity.turn) return false;
		if (identity.thread === threadId) return identity.turn === activeTurnId;
		const expectedTurn = activeTurnsByThread.get(identity.thread);
		return expectedTurn ? identity.turn === expectedTurn : true;
	};

	const writeJobUpdate = async (update) => {
		const nextWriteCount = workerIo.jobStateWrites + 1;
		const result = await updateJobFile(jobDir, async (current) => {
			const next = typeof update === "function" ? await update(current) : { ...current, ...update };
			return { ...next, workerIo: { ...workerIo, jobStateWrites: nextWriteCount } };
		});
		workerIo.jobStateWrites = nextWriteCount;
		return result;
	};

	const enqueueJobUpdate = (update) => {
		updateQueue = updateQueue
			.then(() => writeJobUpdate((current) => ({ ...current, ...update, lastActivityAt: now() })))
			.catch(async (error) => {
				await appendFile(join(jobDir, "worker-errors.log"), `${now()} ${error?.stack ?? error}\n`, { mode: 0o600 });
			});
		return updateQueue;
	};

	const writeBounded = (stream, value, kind) => {
		const bytes = Buffer.byteLength(value);
		const limit = kind === "event" ? maxEventLogBytes : maxStderrLogBytes;
		const used = kind === "event" ? eventLogBytes : stderrLogBytes;
		if (used >= limit) {
			if (kind === "event") eventLogCapped = true;
			else stderrLogCapped = true;
			return false;
		}
		const remaining = limit - used;
		if (kind === "event" && bytes > remaining) {
			// Never leave a truncated JSON record at the end of events.jsonl.
			eventLogCapped = true;
			return false;
		}
		const chunk = bytes <= remaining ? value : Buffer.from(value).subarray(0, remaining);
		stream.write(chunk);
		if (kind === "event") {
			eventLogBytes += Math.min(bytes, remaining);
			eventLogCapped ||= bytes > remaining;
		} else {
			stderrLogBytes += Math.min(bytes, remaining);
			stderrLogCapped ||= bytes > remaining;
		}
		return true;
	};

	const writeAuditEvent = (message) => {
		const compacted = rawEventTrace ? null : compactCodexAuditEvent(message);
		const record = rawEventTrace ? message : compacted;
		if (!record) return compacted;
		if (writeBounded(eventsStream, `${JSON.stringify(record)}\n`, "event")) workerIo.auditRecordsWritten += 1;
		return compacted;
	};

	const cancelNotificationUpdate = () => {
		if (notificationUpdateTimer) clearTimeout(notificationUpdateTimer);
		notificationUpdateTimer = undefined;
		pendingNotificationUpdate = null;
	};

	const flushNotificationUpdate = () => {
		if (notificationUpdateTimer) clearTimeout(notificationUpdateTimer);
		notificationUpdateTimer = undefined;
		const update = pendingNotificationUpdate;
		pendingNotificationUpdate = null;
		if (!update) return updateQueue;
		lastNotificationFlushAt = Date.now();
		workerIo.progressUpdatesPersisted += 1;
		return enqueueJobUpdate(update);
	};

	const queueNotificationUpdate = (update) => {
		pendingNotificationUpdate = { ...(pendingNotificationUpdate ?? {}), ...update };
		if (!notificationUpdateTimer) {
			const delayMs = lastNotificationFlushAt === 0 ? 100 : 400;
			notificationUpdateTimer = setTimeout(() => void flushNotificationUpdate(), delayMs);
		}
	};

	const activeActivityProjection = () => ({
		activeActivities: [...activeObjectiveActivities.values()].slice(0, 8),
		activeActivityCount: activeObjectiveActivities.size,
	});

	const send = (message) => {
		if (!child?.stdin?.writable) throw new Error("Codex app-server stdin is not writable");
		child.stdin.write(`${JSON.stringify(message)}\n`);
	};

	const rpcRequest = (method, params, timeoutMs = 60_000) => {
		const id = rpcSequence++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pendingRpc.delete(id);
				reject(new Error(`Codex app-server request timed out: ${method}`));
			}, timeoutMs);
			pendingRpc.set(id, { method, resolve, reject, timer });
			try {
				send({ id, method, params });
			} catch (error) {
				clearTimeout(timer);
				pendingRpc.delete(id);
				reject(error);
			}
		});
	};

	const settleHumanRequest = async (record, response) => {
		await writeJsonAtomic(join(jobDir, "requests", `${record.id}.json`), {
			...record,
			status: "resolved",
			resolvedAt: now(),
			responseLength: response.response?.length ?? JSON.stringify(response.answers ?? {}).length,
			responseSha256: createHash("sha256").update(response.response || JSON.stringify(response.answers ?? {})).digest("hex"),
		});
		await enqueueJobUpdate({ status: "running", pendingRequest: null, progress: "Codex received Research Pi response" });
	};

	const waitForHumanResponse = async (record) => {
		cancelNotificationUpdate();
		await writeJsonAtomic(join(jobDir, "requests", `${record.id}.json`), record);
		await enqueueJobUpdate({
			status: "input_required",
			pendingRequest: publicPendingRequest(record),
			progress: record.secret ? "waiting for direct user secret setup" : "waiting for Research Pi response",
		});
		if (cancellationRequested) throw new Error("Codex job cancelled while waiting for human response");
		if (timedOut) throw new Error(`Codex job timed out after ${request.timeoutMinutes} minutes while waiting for human response`);
		return await new Promise((resolve, reject) => pendingHumanResponses.set(record.id, { resolve, reject, record }));
	};

	const handleServerRequest = async (message) => {
		const method = message.method;
		const params = message.params ?? {};
		const id = requestId(request.jobId, message.id, method);
		try {
			if (method === "item/tool/call" && params.tool === "watch_run") {
				if (submittedResult) throw Error("A final handoff was already submitted");
				if (messageIdentity(message).thread !== threadId) throw Error("Create this watch from the Research Pi worker's own thread");
				const stateRoot = request.watchStateRoot ?? dirname(dirname(dirname(jobDir)));
				const result = await executeActorWatch(stateRoot, { ...request, threadId }, params.arguments);
				send({ id: message.id, result: { success: true, contentItems: [{type: "inputText", text: JSON.stringify(result)}] } });
				return;
			}
			if (method === "item/tool/call" && params.tool === "research_pi_run") {
				if (request.mode !== "executor" || submittedResult) throw new Error("External-run tools require an active executor before final handoff");
				const args = params.arguments ?? {};
				const ownerJobId = args.ownerJobId ?? request.jobId;
				if (ownerJobId !== request.jobId) {
					const owner = await readCodexJob(ownerJobId, { jobRoot: dirname(jobDir), expectedCwd: request.cwd,
						expectedProjectKey: request.projectKey, expectedResearchBranchId: request.branchId ?? null });
					if (args.action === "register" || owner.actorId !== request.actorId || owner.leaderActorId !== request.leaderActorId || owner.researchTrackRef !== request.researchTrackRef) {
						throw new Error("Only this Actor's earlier same-track runs may be inspected or settled after resume");
					}
				}
				let result;
				if (args.action === "list") result = await listCodexExternalRuns(dirname(jobDir), ownerJobId);
				else if (args.action === "register") result = await registerCodexExternalRun(dirname(jobDir), request.jobId, args);
				else if (args.action === "settle") result = await settleCodexExternalRun(dirname(jobDir), ownerJobId, args.runId, args);
				else throw new Error("Unknown external-run action");
				send({ id: message.id, result: { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] } });
				return;
			}
			if (method === "item/tool/call" && params.tool === "research_pi_collaborate") {
				if (submittedResult) throw new Error("A final handoff was already submitted");
				const result = await collaborateWithCodexPeers(request.jobId, params.arguments ?? {}, { jobRoot: dirname(jobDir) });
				send({ id: message.id, result: { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] } });
				return;
			}
			if (method === "item/tool/call" && params.tool === "submit_research_pi_result") {
				const candidate = request.mode === "advisor"
					? params.arguments
					: normalizeExecutorResult(params.arguments);
				if (submittedResult) {
					if (JSON.stringify(submittedResult) !== JSON.stringify(candidate)) {
						throw new Error("Codex attempted to replace an already submitted final result");
					}
				} else {
					submittedResult = candidate;
				}
				send({
					id: message.id,
					result: {
						success: true,
						contentItems: [{ type: "inputText", text: "Research Pi accepted the structured final handoff. End the turn with a brief acknowledgement and no further work." }],
					},
				});
				return;
			}
			if (method === "item/tool/call" && params.tool === "research_pi_host") {
				if (!request.hostCapabilityContext) throw new Error("This Codex job has no Pi session capability ledger");
				const args = params.arguments ?? {};
				if (request.mode === "advisor" && args.action !== "read") {
					throw new Error("Advisor mode may use only external-read host capabilities");
				}
				const input = args.action === "read"
					? { kind: "external-read", path: args.path }
					: args.action === "ssh"
						? {
							kind: "ssh-target",
							target: args.target,
							port: args.port,
							remoteCommand: args.remoteCommand,
							timeoutSeconds: args.timeoutSeconds,
						}
						: args.action === "command"
							? {
								kind: "host-command",
								grantId: args.grantId,
								argv: args.argv ?? [],
								cwd: args.cwd,
								timeoutSeconds: args.timeoutSeconds,
							}
							: {
							kind: "project-script",
							path: args.path,
							args: args.args ?? [],
							timeoutSeconds: args.timeoutSeconds,
						};
				let inspected = await inspectCapabilityAuthorization(request.hostCapabilityContext, input);
				if (!inspected.grant && request.fullAccess === true && request.mode !== "advisor") {
					await createCapabilityGrant(request.hostCapabilityContext, inspected.request, "once");
					inspected = await inspectCapabilityAuthorization(request.hostCapabilityContext, input);
				}
				if (!inspected.grant) {
					const record = {
						version: 1,
						id,
						jobId: request.jobId,
						threadId: params.threadId ?? threadId,
						turnId: params.turnId ?? activeTurnId,
						kind: "host_capability",
						audience: "user",
						question: sourceField(hostCapabilityQuestion(inspected.request, input), 4000, "Host capability question"),
						whyBlocking: "Codex requested host-user authority that is not covered by an active project or Pi-session grant.",
						options: ["Approve once", "Approve this Pi session (24h)", "Trust for this project", "Deny"],
						capability: {
							input,
							context: request.hostCapabilityContext,
						},
						secret: false,
						status: "pending",
						createdAt: now(),
					};
					const response = await waitForHumanResponse(record);
					await settleHumanRequest(record, response);
					inspected = await inspectCapabilityAuthorization(request.hostCapabilityContext, input);
					if (!inspected.grant) {
						send({
							id: message.id,
							result: {
								success: false,
								contentItems: [{ type: "inputText", text: "Research Pi did not approve the requested host capability." }],
							},
						});
						return;
					}
				}
				const result = await executeGrantedCapability(request.hostCapabilityContext, input, {
					signal: hostCapabilityAbort.signal,
					env: process.env,
				});
				let outputReference;
				if (capabilityResultNeedsDetail(result)) {
					const outputPath = join(jobDir, "host-capability-results.jsonl");
					await appendFile(outputPath, `${JSON.stringify({ requestId: id, recordedAt: now(), ...result })}\n`, { mode: 0o600 });
					outputReference = `${outputPath} requestId=${id}`;
				}
				const content = formatCapabilityResultForModel(result, { reference: outputReference });
				send({
					id: message.id,
					result: { success: result.exitCode === 0, contentItems: [{ type: "inputText", text: content }] },
				});
				return;
			}
			if (method === "item/tool/call" && params.tool === "consult_research_pi") {
				const args = params.arguments ?? {};
				if (args.wait !== true && args.why_blocking === undefined) {
					const job = await readCodexJob(request.jobId, { jobRoot: dirname(jobDir) });
					const runtime = await resolveResearchRuntime(job.cwd, runtimeScopeOptions(job));
					const from = await registerCodexRuntimeJob(runtime, job);
					const discussion = await createRuntimeMessage(runtime, {
						type: "notify", from, to: RESEARCH_LEADER_ACTOR_ID,
						workstreamId: job.workstreamId ?? undefined,
						body: sourceField(args.question, 4000, "Discussion"),
						metadata: { kind: "research_discussion", audience: args.audience ?? "leader", jobId: job.id, workspaceKey: job.workspaceKey, workstreamId: job.workstreamId ?? null },
					});
					send({ id: message.id, result: { success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ messageId: discussion.id, status: "queued", replyTo: from }) }] } });
					return;
				}
				const record = {
					version: 1,
					id,
					jobId: request.jobId,
					threadId: params.threadId ?? threadId,
					turnId: params.turnId ?? activeTurnId,
					kind: "leader_consultation",
					audience: args.audience === "user" ? "user" : "leader",
					question: sourceField(args.question ?? "Codex needs guidance.", 4000, "Consultation question"),
					whyBlocking: sourceField(args.why_it_matters ?? args.why_blocking ?? "", 4000, "Consultation reason"),
					options: Array.isArray(args.options) ? args.options.slice(0, 8).map(String) : [],
					secret: false,
					status: "pending",
					createdAt: now(),
				};
				const response = await waitForHumanResponse(record);
				await settleHumanRequest(record, response);
				send({
					id: message.id,
					result: { success: true, contentItems: [{ type: "inputText", text: response.response || JSON.stringify(response.answers) }] },
				});
				return;
			}
			if (method === "item/tool/requestUserInput") {
				const questions = Array.isArray(params.questions) ? params.questions : [];
				const record = {
					version: 1,
					id,
					jobId: request.jobId,
					threadId: params.threadId ?? threadId,
					turnId: params.turnId ?? activeTurnId,
					kind: "user_input",
					audience: questions.some((question) => question.isSecret) ? "user" : "leader",
					question: questions.map((question) => question.question).join("\n"),
					questions,
					secret: questions.some((question) => question.isSecret),
					status: "pending",
					createdAt: now(),
				};
				const response = await waitForHumanResponse(record);
				const answers = response.answers ?? Object.fromEntries(questions.map((question) => [question.id, [response.response]]));
				await settleHumanRequest(record, response);
				send({
					id: message.id,
					result: { answers: Object.fromEntries(Object.entries(answers).map(([key, value]) => [key, { answers: value }])) },
				});
				return;
			}
			// The thread runs with approvalPolicy=never and a project-bound permission profile.
			// Unexpected approval/elicitation requests are denied instead of hanging invisibly.
			send({ id: message.id, result: { decision: "decline", action: "decline", content: null } });
			await appendFile(join(jobDir, "worker-errors.log"), `${now()} denied unsupported server request ${method}\n`, { mode: 0o600 });
		} catch (error) {
			lastError = diagnosticReceipt(error?.stack ?? String(error), 4000, "events.jsonl and stderr.log");
			try {
				send({ id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
			} catch {
				// The app-server may have closed while the human request was pending.
			}
		}
	};

	const handleMessage = (message) => {
		workerIo.appServerMessagesSeen += 1;
		if (message?.method === "item/agentMessage/delta") workerIo.deltaNotificationsSeen += 1;
		const compactedRecord = writeAuditEvent(message);
		if (message?.method && message.id !== undefined) {
			if (!isOwnedServerRequest(message)) {
				workerIo.foreignMessagesIgnored += 1;
				try {
					send({ id: message.id, error: { code: -32001, message: "Research Pi rejected a server request from an unrelated Codex thread or turn" } });
				} catch {
					// The unrelated requester may already have stopped.
				}
				return;
			}
			void handleServerRequest(message);
			return;
		}
		if (message?.id !== undefined && !message.method) {
			const pending = pendingRpc.get(message.id);
			if (!pending) return;
			clearTimeout(pending.timer);
			pendingRpc.delete(message.id);
			if (message.error) {
				pending.reject(new Error(`${pending.method}: ${message.error.message ?? JSON.stringify(message.error)}`));
			} else {
				if (pending.method === "thread/start" || pending.method === "thread/resume") {
					registerRootThread(message.result?.thread?.id ?? request.continuationThreadId);
				}
				if (pending.method === "turn/start") registerRootTurn(message.result?.turn?.id);
				pending.resolve(message.result);
			}
			return;
		}
		const method = message?.method;
		const params = message?.params ?? {};
		const identity = messageIdentity(message);
		if (!identity.thread || !ownedThreadIds.has(identity.thread)) {
			workerIo.foreignMessagesIgnored += 1;
			return;
		}
		if (method === "turn/started" && identity.turn) {
			const expectedTurn = activeTurnsByThread.get(identity.thread);
			if (expectedTurn && expectedTurn !== identity.turn) {
				workerIo.foreignMessagesIgnored += 1;
				return;
			}
			activeTurnsByThread.set(identity.thread, identity.turn);
		}
		const expectedTurn = activeTurnsByThread.get(identity.thread);
		if (identity.turn && expectedTurn && identity.turn !== expectedTurn) {
			workerIo.foreignMessagesIgnored += 1;
			return;
		}
		if (
			(method === "item/started" || method === "item/completed") &&
			params.item?.type === "collabAgentToolCall" &&
			Array.isArray(params.item.receiverThreadIds)
		) {
			for (const childThreadId of params.item.receiverThreadIds) {
				if (typeof childThreadId === "string" && childThreadId) ownedThreadIds.add(childThreadId);
			}
		}
		if (
			identity.thread === threadId &&
			identity.turn === activeTurnId &&
			method === "item/completed" &&
			params.item?.type === "agentMessage" &&
			typeof params.item.text === "string"
		) {
			const phase = String(params.item.phase ?? "").trim();
			if (phase === "final_answer") finalAgentText = params.item.text;
			else if (!phase) unphasedAgentText = params.item.text;
			else if (phase === "commentary") lastCommentaryText = diagnosticReceipt(params.item.text, 2000, "events.jsonl");
		}
		if (method === "error") lastError = diagnosticReceipt(params.error?.message ?? params.message ?? JSON.stringify(params), 4000, "events.jsonl");
		if (method === "thread/tokenUsage/updated" && identity.thread === threadId && identity.turn === activeTurnId) {
			const usage = params.tokenUsage;
			const tokens = usage?.last?.totalTokens, contextWindow = usage?.modelContextWindow;
			if (Number.isFinite(usage?.total?.totalTokens)) queueNotificationUpdate({
				usage: usage.total,
				contextUsage: Number.isFinite(tokens) && contextWindow > 0 ? {tokens, contextWindow} : null,
			});
		}
		const activityUpdate = projectCodexActivityUpdate(
			message,
			rawEventTrace ? undefined : { record: compactedRecord },
		);
		if (activityUpdate?.phase === "started") {
			const key = activityUpdate.activity.id ?? `${activityUpdate.activity.category}:${activityUpdate.activity.summary}`;
			activeObjectiveActivities.delete(key);
			activeObjectiveActivities.set(key, activityUpdate.activity);
			while (activeObjectiveActivities.size > 32) activeObjectiveActivities.delete(activeObjectiveActivities.keys().next().value);
			currentObjectiveActivity = [...activeObjectiveActivities.values()].at(-1) ?? null;
			queueNotificationUpdate({ currentActivity: currentObjectiveActivity, ...activeActivityProjection() });
		} else if (activityUpdate?.phase === "completed") {
			const completed = activityUpdate.activity;
			const key = completed.id ?? `${completed.category}:${completed.summary}`;
			activeObjectiveActivities.delete(key);
			currentObjectiveActivity = [...activeObjectiveActivities.values()].at(-1) ?? null;
			queueNotificationUpdate({ currentActivity: currentObjectiveActivity, lastActivity: completed, ...activeActivityProjection() });
		} else if (method === "error") {
			const progress = describeCodexNotification(message);
			const progressChanged = progress && progress !== lastNotificationProgress;
			if (progressChanged) lastNotificationProgress = progress;
			if (progressChanged) queueNotificationUpdate({ progress });
		}
		if (
			method === "turn/completed" &&
			identity.thread === threadId &&
			identity.turn === activeTurnId
		) {
			resolveTurn(params.turn ?? { status: "completed" });
		}
	};

	const processCommands = async () => {
		if (processingCommands) {
			commandsDirty = true;
			return activeCommandsPromise;
		}
		processingCommands = true;
		const run = (async () => {
			try {
				do {
					commandsDirty = false;
					let entries = [];
					try {
						entries = await readdir(join(jobDir, "commands"));
					} catch (error) {
						if (error?.code !== "ENOENT") throw error;
					}
					for (const name of entries.filter((entry) => entry.endsWith(".json")).sort()) {
						if (handledCommands.has(name)) continue;
						handledCommands.add(name);
						const path = join(jobDir, "commands", name);
						let command;
						try {
							command = await readJson(path);
							if (command.status !== "pending") continue;
							const { response: commandResponse, answers: commandAnswers, ...safeCommand } = command;
							if (command.type === "respond") {
								const pending = pendingHumanResponses.get(command.requestId);
								if (!pending) throw new Error(`No pending Codex request ${command.requestId}`);
								pendingHumanResponses.delete(command.requestId);
								pending.resolve({ response: commandResponse ?? "", answers: commandAnswers ?? null });
							} else if (command.type === "steer" || command.type === "peer_message") {
								if (!threadId || !activeTurnId) throw new Error("Codex job has no active turn to steer");
								if (submittedResult && command.type === "peer_message") throw new Error("Peer handoff already submitted; message was not delivered");
								await rpcRequest("turn/steer", {
									threadId,
									expectedTurnId: activeTurnId,
									input: await turnInput(request.cwd, command.type === "peer_message" ? formatPeerMessage(command) : command.message, command.imagePaths),
								});
							} else if (command.type === "cancel") {
								requestCancellation();
							} else {
								throw new Error(`Unsupported Codex command ${command.type}`);
							}
							await writeJsonAtomic(path, {
								...safeCommand,
								status: "applied",
								appliedAt: now(),
								...(command.type === "respond"
									? {
										responseLength: commandResponse?.length ?? JSON.stringify(commandAnswers ?? {}).length,
										responseSha256: createHash("sha256").update(commandResponse || JSON.stringify(commandAnswers ?? {})).digest("hex"),
									}
									: {}),
							});
							if (command.runtimeMessageId) {
								const scope = runtimeScopeOptions(request);
								const runtime = await resolveResearchRuntime(
									request.cwd,
									command.runtimeRoot ? { ...scope, runtimeRoot: command.runtimeRoot } : scope,
								);
								await settleRuntimeMessage(runtime, command.runtimeMessageId, "delivered", { actorId: command.runtimeActorId });
							}
						} catch (error) {
							const { response: _response, answers: _answers, ...safeCommand } = command ?? {};
							await writeJsonAtomic(path, { ...safeCommand, status: "failed", failedAt: now(), error: error instanceof Error ? error.message : String(error) });
							if (command?.runtimeMessageId) {
								const scope = runtimeScopeOptions(request);
								const runtime = await resolveResearchRuntime(
									request.cwd,
									command.runtimeRoot ? { ...scope, runtimeRoot: command.runtimeRoot } : scope,
								);
								await settleRuntimeMessage(runtime, command.runtimeMessageId, "superseded", { actorId: command.runtimeActorId, reason: "native_delivery_failed" });
							}
							enqueueJobUpdate({ progress: `command failed: ${error instanceof Error ? error.message : String(error)}` });
						}
					}
				} while (commandsDirty && !turnFinished);
			} finally {
				processingCommands = false;
			}
		})();
		activeCommandsPromise = run;
		return run;
	};

	const checkEarlyCancel = async () => {
		if (cancellationRequested) return true;
		let cancelled = false;
		const current = await readJson(join(jobDir, "job.json")).catch(() => null);
		if (current?.status === "cancelling") cancelled = true;
		let entries = [];
		try {
			entries = await readdir(join(jobDir, "commands"));
		} catch (error) {
			if (error?.code !== "ENOENT") throw error;
		}
		for (const name of entries.filter((entry) => entry.endsWith(".json")).sort()) {
			const path = join(jobDir, "commands", name);
			const command = await readJson(path).catch(() => null);
			if (command?.status === "pending" && command.type === "cancel") {
				cancelled = true;
				handledCommands.add(name);
				await writeJsonAtomic(path, { ...command, status: "applied", appliedAt: now() }).catch(() => undefined);
			}
		}
		if (!cancelled) return false;
		cancellationRequested = true;
		await writeJobUpdate((job) => ({
			...job,
			status: "cancelled",
			workerPid: process.pid,
			workerInstanceId: request.workerInstanceId,
			finishedAt: job.finishedAt ?? now(),
			currentActivity: null,
			activeActivities: [],
			activeActivityCount: 0,
			progress: "cancelled before execution started",
			lastActivityAt: now(),
		}));
		return true;
	};

	const rejectPendingHumanResponses = (reason) => {
		const error = new Error(reason);
		for (const [id, pending] of pendingHumanResponses) {
			pendingHumanResponses.delete(id);
			pending.reject(error);
		}
	};

	const terminateChild = (signal = "SIGTERM") => {
		if (!child || child.exitCode !== null) return;
		try {
			child.kill(signal);
		} catch {
			// Child may have exited between the checks.
		}
	};

	const abortActiveTurn = ({ reason, status = null, progress, killDelayMs = 7_000 }) => {
		if (abortTriggered) return;
		abortTriggered = true;
		hostCapabilityAbort.abort();
		rejectPendingHumanResponses(reason);
		enqueueJobUpdate({ ...(status ? { status } : {}), progress });
		if (threadId && activeTurnId) {
			void rpcRequest("turn/interrupt", { threadId, turnId: activeTurnId }, 5000).catch(() => terminateChild("SIGTERM"));
		} else {
			terminateChild("SIGTERM");
		}
		if (killEscalationTimer) clearTimeout(killEscalationTimer);
		killEscalationTimer = setTimeout(() => terminateChild("SIGKILL"), killDelayMs);
		killEscalationTimer.unref();
	};

	const requestCancellation = () => {
		cancellationRequested = true;
		abortActiveTurn({
			reason: "Codex job cancelled",
			status: "cancelling",
			progress: "interrupting Codex turn",
		});
	};

	process.on("SIGTERM", () => {
		requestCancellation();
	});

	try {
		const workerLeasePath = join(jobDir, "worker-lease.json");
		const publishWorkerLease = () => workerLeaseUpdate = workerLeaseUpdate.catch(() => undefined).then(() => writeJsonAtomic(workerLeasePath, {
			version: 1, jobId: request.jobId, workerInstanceId: request.workerInstanceId,
			pid: process.pid, heartbeatAt: now(),
		}));
		await publishWorkerLease();
		workerLeaseTimer = setInterval(() => {
			void publishWorkerLease().catch(() => undefined);
		}, 4_000);
		workerLeaseTimer.unref();
		let cancelledBeforeStart = false;
		await writeJobUpdate((current) => {
			if (current.status === "cancelling") {
				cancelledBeforeStart = true;
				return {
					...current,
					status: "cancelled",
					workerPid: process.pid,
					workerInstanceId: request.workerInstanceId,
					finishedAt: now(),
					progress: "cancelled before execution started",
					lastActivityAt: now(),
				};
			}
			return {
				...current,
				status: "running",
				workerPid: process.pid,
				workerInstanceId: request.workerInstanceId,
				startedAt: now(),
				progress: request.continuationThreadId ? "connecting to Codex app-server and resuming thread" : "connecting to Codex app-server",
				lastActivityAt: now(),
			};
		});
		if (cancelledBeforeStart || cancellationRequested) return;

		const baseRuntime = await resolveSystemRuntimePolicy();
		const codexBin = await resolveExecutablePath(request.codexBin, {
			cwd: request.boundaryRoot ?? request.cwd,
			environment: process.env,
		});
		const systemRuntime = codexRuntimePolicy(baseRuntime, codexBin);
		const permissionArgs = codexPermissionConfigArguments(
			request.mode,
			request.boundaryRoot ?? request.cwd,
			request.runtimeTmp,
			request.gitIdentity,
			systemRuntime,
			{ fullAccess: request.fullAccess === true },
		);
		if (await checkEarlyCancel()) return;
		if (!request.skipSandboxPreflight) {
			await writeJobUpdate((current) => ({
				...current,
				progress: "validating Codex project, Git, and system-runtime permissions",
				lastActivityAt: now(),
			}));
			await runCodexSandboxPreflight({
				codexBin,
				mode: request.mode,
				cwd: request.boundaryRoot ?? request.cwd,
				runtimeTmp: request.runtimeTmp,
				gitIdentity: request.gitIdentity,
				runtimePolicy: systemRuntime,
				environment: process.env,
				fullAccess: request.fullAccess === true,
			});
		}
		const appServerArgs = [
			...permissionArgs,
			...codexModelConfigArgs(request),
			"app-server",
			"--stdio",
		];
		const codexStateHome = join(dirname(dirname(jobDir)), "state");
		await mkdir(codexStateHome, { recursive: true, mode: 0o700 });
		const codexChildEnvironment = sanitizeCodexEnvironment(process.env, request.hostCapabilityContext?.wslVersion);
		if (request.runtimeTmp) Object.assign(codexChildEnvironment, projectTemporaryEnvironment(request.runtimeTmp));
		// The worker retains the opaque SSH agent handle for research_pi_host;
		// the sandboxed Codex process itself must not even inherit its path.
		delete codexChildEnvironment.SSH_AUTH_SOCK;
		child = spawn(codexBin, appServerArgs, {
			cwd: request.cwd,
			detached: false,
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...codexChildEnvironment, CODEX_SQLITE_HOME: codexStateHome },
		});
		await writeJobUpdate((current) => ({ ...current, codexPid: child.pid ?? null, lastActivityAt: now() }));
		child.stderr.on("data", (chunk) => {
			stderrTail = diagnosticTail(`${stderrTail}${chunk.toString()}`, 12000);
			writeBounded(stderrStream, chunk, "stderr");
		});
		child.stdout.on("data", (chunk) => {
			stdoutBuffer += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
			const lines = stdoutBuffer.split("\n");
			stdoutBuffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					handleMessage(JSON.parse(line));
				} catch {
					writeBounded(eventsStream, `${JSON.stringify({
						timestamp: now(),
						malformed: line.length <= 4000 ? line : undefined,
						malformedLength: line.length,
						malformedHash: createHash("sha256").update(line).digest("hex"),
					})}\n`, "event");
				}
			}
		});
		const rejectAppServer = (error) => {
			for (const pending of pendingRpc.values()) {
				clearTimeout(pending.timer);
				pending.reject(error);
			}
			pendingRpc.clear();
			rejectTurn(error);
		};
		child.on("error", (error) => rejectAppServer(error));
		child.on("close", (code, signal) => {
			stdoutBuffer += stdoutDecoder.end();
			if (stdoutBuffer.trim()) {
				try {
					handleMessage(JSON.parse(stdoutBuffer));
				} catch {
					// The stderr/exit error below is more useful than a final malformed fragment.
				}
			}
			rejectAppServer(new Error(`Codex app-server exited before turn completion (code=${code}, signal=${signal})`));
		});

		await rpcRequest("initialize", {
			clientInfo: { name: "research_pi", title: "Research Pi Harness", version: "0.1.0" },
			capabilities: {
				experimentalApi: true,
				optOutNotificationMethods: ["item/agentMessage/delta"],
			},
		}, 30_000);
		send({ method: "initialized", params: {} });
		try {
			const sqliteLogs = configureCodexSqliteLogs(codexStateHome);
			await enqueueJobUpdate({
				codexSqliteLogs: {
					mode: sqliteLogs.mode,
					database: sqliteLogs.databasePath ? basename(sqliteLogs.databasePath) : null,
				},
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await appendFile(join(jobDir, "worker-errors.log"), `${now()} could not configure Codex SQLite logs: ${message}\n`, { mode: 0o600 });
			await enqueueJobUpdate({ codexSqliteLogs: { mode: "unavailable", database: null, error: diagnosticReceipt(message, 1000, "stderr.log") } });
		}

		const dynamicTools = [
			actorWatchTool,
			CODEX_COLLABORATION_TOOL,
			...(request.mode === "executor" ? [CODEX_RUN_TOOL] : []),
			{
				type: "function",
				name: "submit_research_pi_result",
				description: request.mode === "advisor"
					? "Submit the advisor working synthesis exactly once when the consultation turn is ready to hand back to Research Pi. Do not use this for commentary or progress updates."
					: "Submit the executor's structured final handoff exactly once, only after the delegated objective succeeds (including a credible negative result or isolated confounder when that answers the task), reaches a genuine blocker, or irrecoverably fails. Do not use this for plans, preambles, audit checkpoints, or progress updates.",
				inputSchema: resultInputSchema,
			},
			{
				type: "function",
				name: "research_pi_host",
				description:
					request.hostCapabilityContext?.wslVersion !== undefined
						? "Use Research Pi host capabilities for justified SSH or host-user operations. Project-trusted SSH targets run automatically; WSL host commands and project scripts require one-shot approval and cannot invoke Windows interop. For a listed command grant, pass grantId so its approved cwd is restored. A missing grant pauses this same tool call for the Pi TUI decision; do not duplicate it through consult_research_pi. Normal uv/Python/shell commands stay in the project sandbox. Advisor mode may use read only."
						: "Use Research Pi host capabilities for justified SSH or host-user operations. Project-trusted SSH targets and command prefixes run automatically. For a listed command grant, pass grantId so its approved cwd is restored; do not switch capability kind or create a shell wrapper after a cwd mismatch. A missing grant pauses this same tool call for the Pi TUI decision; do not duplicate it through consult_research_pi. Normal uv/Python/shell commands stay in the project sandbox. Advisor mode may use read only.",
				inputSchema: {
					type: "object",
					additionalProperties: false,
					required: ["action"],
					properties: {
						action: { type: "string", enum: ["read", "ssh", "command", "script"] },
						path: { type: "string", maxLength: 4096 },
						target: { type: "string", maxLength: 255 },
						port: { type: "integer", minimum: 1, maximum: 65535 },
						remoteCommand: { type: "string", maxLength: 32768 },
						grantId: { type: "string", pattern: "^grant-[A-Za-z0-9]{8}$" },
						argv: { type: "array", maxItems: 128, items: { type: "string", maxLength: 4096 } },
						cwd: { type: "string", maxLength: 4096 },
						args: { type: "array", maxItems: 64, items: { type: "string", maxLength: 4096 } },
						timeoutSeconds: { type: "integer", minimum: 1, maximum: 86400 },
					},
				},
			},
			{
				type: "function",
				name: "consult_research_pi",
				description: "Discuss questions, disagreements or findings that affect the Leader's or user's next decision. Routine progress and receipt acknowledgements belong in activity logs; final handoffs use submit_research_pi_result without a duplicate consultation. Default queues a discussion while you continue; set wait=true when you need an answer. Ask the Leader to arrange an unavailable advisor when useful.",
				inputSchema: {
					type: "object",
					additionalProperties: false,
					required: ["question"],
					properties: {
						audience: { type: "string", enum: ["leader", "user"] },
						question: { type: "string", maxLength: 4000 },
						wait: { type: "boolean", description: "Default false (queues message while you keep working). Set wait=true if your next step depends on the answer or if you have no other independent work left before finishing the turn." },
						options: { type: "array", maxItems: 8, items: { type: "string", maxLength: 1000 } },
					},
				},
			},
		];
		const threadParams = {
			cwd: request.cwd,
			model: request.model,
			...codexServiceTierParams(request.serviceTier),
			approvalPolicy: "never",
			permissions: request.sandbox,
		};
		// Dynamic tools are a thread/start-only capability in the App Server
		// protocol. Compatible Research Pi threads retain the tools they were
		// created with; legacy threads are refreshed by resumeCodexJob.
		const threadResponse = request.continuationThreadId
			? await rpcRequest("thread/resume", { ...threadParams, threadId: request.continuationThreadId }, 60_000)
			: await rpcRequest("thread/start", { ...threadParams, serviceName: "research_pi", dynamicTools }, 60_000);
		registerRootThread(threadResponse?.thread?.id ?? request.continuationThreadId);
		if (!threadId) throw new Error("Codex app-server did not return a thread id");
		if (await checkEarlyCancel()) return;
		if (request.mode === "executor") {
			const startedAt = now();
			await writeJobUpdate((current) => ({
				...current,
				progress: "execution intent durably recorded; starting Codex turn",
				sideEffect: { ...current.sideEffect, state: "started", startedAt },
				lastActivityAt: startedAt,
			}));
			sideEffectStarted = true;
		}
		const turnResponse = await rpcRequest(
			"turn/start",
			{
				threadId,
				input: await turnInput(request.cwd, request.prompt, request.imagePaths),
				cwd: request.cwd,
				model: request.model,
				effort: request.reasoningEffort,
				...codexServiceTierParams(request.serviceTier),
				approvalPolicy: "never",
				permissions: request.sandbox,
			},
			60_000,
		);
		registerRootTurn(turnResponse?.turn?.id);
		if (!activeTurnId) throw new Error("Codex app-server did not return a turn id");
		await enqueueJobUpdate({ threadId, activeTurnId, progress: "Codex turn running" });

		const triggerCommands = () => {
			void processCommands().catch((error) => {
				enqueueJobUpdate({ progress: `command monitor retry: ${error instanceof Error ? error.message : String(error)}` });
			});
		};
		const attachCommandsWatcher = () => {
			if (commandsDirWatcher) return;
			try {
				commandsDirWatcher = watchFs(join(jobDir, "commands"), { persistent: false }, () => triggerCommands());
				commandsDirWatcher.on("error", () => {
					commandsDirWatcher?.close();
					commandsDirWatcher = undefined;
				});
			} catch {
				// commands/ may not exist until the first command is queued.
			}
		};
		try {
			jobDirWatcher = watchFs(jobDir, { persistent: false }, (_event, name) => {
				if (!name || name === "commands") {
					attachCommandsWatcher();
					triggerCommands();
				}
			});
			jobDirWatcher.on("error", () => {
				jobDirWatcher?.close();
				jobDirWatcher = undefined;
			});
		} catch {
			// Fall back cleanly to interval polling.
		}
		attachCommandsWatcher();
		triggerCommands();
		commandTimer = setInterval(triggerCommands, jobDirWatcher ? 1_500 : 300);
		if (Number.isFinite(request.timeoutMinutes) && request.timeoutMinutes > 0) {
			timeout = setTimeout(() => {
				timedOut = true;
				abortActiveTurn({
					reason: `Codex job timed out after ${request.timeoutMinutes} minutes`,
					progress: `timeout after ${request.timeoutMinutes} minutes; interrupting turn`,
				});
			}, request.timeoutMinutes * 60_000);
		}

		const turn = await turnDone;
		turnFinished = true;
		if (timeout) clearTimeout(timeout);
		if (commandTimer) clearInterval(commandTimer);
		jobDirWatcher?.close();
		jobDirWatcher = undefined;
		commandsDirWatcher?.close();
		commandsDirWatcher = undefined;
		await activeCommandsPromise.catch(() => undefined);
		await flushNotificationUpdate();
		await updateQueue;
		const turnFailed = turn?.status === "failed";
		if (turnFailed) lastError = diagnosticReceipt(turn.error?.message ?? (lastError || "Codex turn failed"), 4000, "events.jsonl and stderr.log");
		const resultText = finalAgentText || unphasedAgentText;
		const missingFinalError = !resultText && !submittedResult
			? `Codex turn completed without a final_answer item.${lastCommentaryText ? ` Last commentary: ${lastCommentaryText}` : ""}`
			: "";
		const result = submittedResult ?? parseStructuredResult(resultText, turnFailed ? lastError : missingFinalError, request.mode);
		const resultPath = join(jobDir, "result.json");
		await writeJsonAtomic(resultPath, result);
		const status = cancellationRequested ? "cancelled" : !turnFailed && !timedOut && (submittedResult || resultText) ? "completed" : "failed";
		const settledAt = now();
		const gitAfter = await getGitSnapshot(request.cwd, { fresh: true });
		await supersedePendingCodexRequests(request.jobId, {
			jobRoot: dirname(jobDir),
			terminalStatus: status,
		}).catch(() => undefined);
		await writeJobUpdate((current) => ({
			...current,
			status,
			finishedAt: settledAt,
			threadId,
			activeTurnId: null,
			pendingRequest: null,
			currentActivity: null,
			activeActivities: [],
			activeActivityCount: 0,
			exitCode: status === "completed" ? 0 : 1,
			progress: cancellationRequested ? "cancelled" : timedOut ? "timed out" : status,
			gitAfter,
			resultPath,
			resultSource: submittedResult ? "submit_research_pi_result" : finalAgentText ? "final_answer" : unphasedAgentText ? "unphased_message" : "fallback",
			error: status === "failed" ? lastError || "Codex turn failed" : null,
			sideEffect: request.mode === "executor"
				? { ...current.sideEffect, state: "settled", outcome: status, settledAt }
				: current.sideEffect,
			logCapped: { events: eventLogCapped, stderr: stderrLogCapped },
			lastActivityAt: now(),
		}));
	} catch (error) {
		await flushNotificationUpdate();
		await updateQueue;
		lastError = diagnosticReceipt(error?.stack ?? String(error), 12000, "events.jsonl and stderr.log");
		const resultPath = join(jobDir, "result.json");
		await writeJsonAtomic(resultPath, submittedResult ?? parseStructuredResult(finalAgentText || unphasedAgentText, lastError, request.mode)).catch(() => undefined);
		const unknownOutcome = request.mode === "executor" && sideEffectStarted;
		const finishedAt = now();
		const terminalStatus = unknownOutcome ? "outcome_unknown" : cancellationRequested ? "cancelled" : "failed";
		await supersedePendingCodexRequests(request.jobId, {
			jobRoot: dirname(jobDir),
			terminalStatus,
		}).catch(() => undefined);
		await writeJobUpdate((current) => ({
			...current,
			status: terminalStatus,
			finishedAt,
			activeTurnId: null,
			pendingRequest: null,
			currentActivity: null,
			activeActivities: [],
			activeActivityCount: 0,
			progress: unknownOutcome ? "worker lost after side effects may have started" : cancellationRequested ? "cancelled" : "worker failed",
			resultPath,
			error: lastError,
			sideEffect: unknownOutcome
				? { ...current.sideEffect, state: "unknown", unknownAt: finishedAt }
				: current.sideEffect,
			logCapped: { events: eventLogCapped, stderr: stderrLogCapped },
			lastActivityAt: now(),
		})).catch(() => undefined);
	} finally {
		hostCapabilityAbort.abort();
		rejectPendingHumanResponses("Codex app-server worker stopped");
		if (killEscalationTimer) clearTimeout(killEscalationTimer);
		if (timeout) clearTimeout(timeout);
		if (commandTimer) clearInterval(commandTimer);
		if (workerLeaseTimer) clearInterval(workerLeaseTimer);
		jobDirWatcher?.close();
		commandsDirWatcher?.close();
		await activeCommandsPromise.catch(() => undefined);
		await workerLeaseUpdate.catch(() => undefined);
		cancelNotificationUpdate();
		for (const pending of pendingRpc.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error("Codex app-server worker stopped"));
		}
		pendingRpc.clear();
		terminateChild("SIGTERM");
		await delay(100);
		terminateChild("SIGKILL");
		eventsStream.end();
		stderrStream.end();
		// stderr.log already contains the stream. Preserve a second tail only when
		// the bounded log dropped later diagnostics after reaching its cap.
		if (stderrLogCapped && stderrTail) {
			await appendFile(join(jobDir, "stderr-tail.log"), stderrTail, { mode: 0o600 }).catch(() => undefined);
		}
		await releaseWriterLock(request.lockPath, request.jobId).catch(() => undefined);
		await releaseCodexResources(dirname(jobDir), request.jobId).catch(() => undefined);
		await unlink(join(jobDir, "worker-lease.json")).catch(() => undefined);
	}
}

main().catch((error) => {
	process.stderr.write(`${error?.stack ?? error}\n`);
	process.exitCode = 1;
});
