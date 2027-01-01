import {buildFrontier, resolveEvidenceQuestion, findQuestion, frontierSummary} from "../lib/research-frontier.mjs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sha256 } from "../lib/fs-atomic.mjs";
import { resolveTwinProjectPolicy } from "../lib/companion-settings.mjs";
import { captureTwinSignal, evaluateTwinStaleness, shouldCaptureExperiment } from "../lib/companion-twin.mjs";
import {
	changeResearchFrontier, runtimeSessionInheritancePolicy,
	readRuntimeSnapshot,
	recordRuntimeEvidence,
	resolveResearchRuntime,
	resolveRuntimeResearchTrack,
} from "../lib/research-runtime.mjs";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

interface GitIdentity {
	root?: string;
	commit?: string;
	dirty?: boolean;
}

type PredictionStatus = "preregistered" | "recorded_before_observation" | "not_recorded" | "not_applicable" | "unspecified";
type EvidenceMode = "confirmatory" | "exploratory" | "diagnostic" | "validity_failure";

interface ExperimentRecord {
	id: string;
	timestamp: string;
	question: string;
	hypothesis: string;
	intervention: string;
	prediction: string;
	predictionStatus: PredictionStatus;
	evidenceMode: EvidenceMode;
	registrationRef?: string;
	validityChecks: string[];
	observation: string;
	validityJudgment: "valid" | "invalid" | "inconclusive";
	conclusion: string;
	nextStep: string;
	runId?: string;
	runGitCommit?: string;
	artifacts: string[];
	metrics?: Record<string, number | string>;
	trackRef: string;
	trackLabel: string;
	idempotencyKeyHash: string;
	contentFingerprint: string;
	sessionId: string;
	sessionFile?: string;
	model?: string;
	recordedAtGit: GitIdentity;
}

export function sanitizeMetrics(input: unknown): Record<string, number | string> | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const out: Record<string, number | string> = {};
	let count = 0;
	for (const [rawKey, rawVal] of Object.entries(input)) {
		const key = String(rawKey).trim();
		if (!key || key.length > 64 || key === "__proto__" || key === "constructor" || key === "prototype") continue;
		let val: number | string;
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

function recordContent(value: Partial<ExperimentRecord>) {
	const normalizedMetrics = sanitizeMetrics(value.metrics);
	const content: Record<string, unknown> = {
		question: value.question ?? "",
		hypothesis: value.hypothesis ?? "",
		intervention: value.intervention ?? "",
		prediction: value.prediction ?? "",
		predictionStatus: value.predictionStatus ?? "not_recorded",
		evidenceMode: value.evidenceMode ?? "exploratory",
		registrationRef: value.registrationRef ?? "",
		validityChecks: value.validityChecks ?? [],
		observation: value.observation ?? "",
		validityJudgment: value.validityJudgment ?? "inconclusive",
		conclusion: value.conclusion ?? "",
		nextStep: value.nextStep ?? "",
		runId: value.runId ?? "",
		runGitCommit: value.runGitCommit ?? "",
		artifacts: value.artifacts ?? [],
		trackRef: value.trackRef ?? "project:initial",
		trackLabel: value.trackLabel ?? "initial project track",
	};
	if (normalizedMetrics) {
		content.metrics = Object.fromEntries(
			Object.entries(normalizedMetrics).sort(([a], [b]) => a.localeCompare(b)),
		);
	}
	return content;
}

function contentFingerprint(value: Partial<ExperimentRecord>): string {
	return sha256(JSON.stringify(recordContent(value)));
}

async function readLedgerRecords(path: string): Promise<ExperimentRecord[]> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const records: ExperimentRecord[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value = JSON.parse(line);
			if (value && typeof value === "object" && typeof value.id === "string") records.push(value);
		} catch {
			// One malformed historical line must not block a new append-only record.
		}
	}
	return records;
}

export default function (pi: ExtensionAPI) {
	async function getGitIdentity(cwd: string, signal?: AbortSignal): Promise<GitIdentity> {
		const root = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd, signal, timeout: 5000 });
		if (root.code !== 0) return {};

		const repoRoot = root.stdout.trim();
		const head = await pi.exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: repoRoot, signal, timeout: 5000 });
		const status = await pi.exec("git", ["status", "--porcelain=v1", "--untracked-files=normal"], { cwd: repoRoot, signal, timeout: 5000 });
		return {
			root: repoRoot,
			commit: head.code === 0 ? head.stdout.trim() : undefined,
			dirty: status.code === 0 ? status.stdout.trim().length > 0 : undefined,
		};
	}

	pi.registerTool({
		name: "record_experiment",
		label: "Record Experiment",
		description: "Persist one canonical lightweight research memo when an observation changes a research judgment. This ledger entry replaces routine duplicate Markdown; it does not create or copy artifacts.",
		promptSnippet: "Record a decision-changing experiment result in the project research ledger",
		promptGuidelines: [
			"Use record_experiment only after a result materially changes a research judgment; choose evidenceMode honestly: confirmatory for an ex-ante prediction, exploratory for unplanned findings, diagnostic for a mechanism/failure-localization check, and validity_failure when the intended experiment cannot be interpreted.",
			"Ordinary fixes, probes, and successful commands need no memo. For a decision-changing result, use 5–8 short statements across the fields plus exact evidence references. Do not repeat background or fill optional fields for completeness. This entry is the complete memo: no duplicate Markdown, report, activation note, or artifact bundle. Documents require a real document deliverable, not merely task completion.",
			"artifacts are concise references to already-existing canonical evidence. Do not copy generated outputs into the repository or enumerate raw shards, checkpoints, rollouts, panels, or seed rows.",
			"Never reconstruct a hypothesis, prediction, validity check, registration, or next step to satisfy the tool. Confirmatory evidence needs a real observation-before prediction; preregistered needs registrationRef; valid needs an actual validity check.",
			"For an older route, provide its exact trackRef. Provide runGitCommit when known; recordedAtGit never substitutes for executed-code identity.",
		],
		parameters: Type.Object({
			question: Type.Union([Type.String({minLength:1,maxLength:600}), Type.Object({
				ref:Type.String({minLength:1,maxLength:80}),detail:Type.Optional(Type.String({minLength:1,maxLength:600})),
				alsoAffects:Type.Optional(Type.Array(Type.Object({
					ref:Type.String({minLength:1,maxLength:80}),
					role:Type.Optional(Type.Union([Type.Literal("test"),Type.Literal("context"),Type.Literal("origin")])),
				},{additionalProperties:false}),{maxItems:6})),
			},{additionalProperties:false})],{description:"For a planned experiment use {ref: design or question ID, detail: optional more specific question, alsoAffects?: secondary frontier links}. Otherwise a plain question."}),
			hypothesis: Type.Optional(Type.String({ maxLength: 800, description: "Hypothesis evaluated; required only for confirmatory evidence, otherwise omit rather than reconstructing one" })),
			intervention: Type.String({ maxLength: 1200, description: "What was changed, compared, or inspected; refer to the existing configuration rather than copying it" }),
			prediction: Type.Optional(Type.String({ maxLength: 800, description: "Pre-observation distinguishing prediction, only if it was actually recorded; omit rather than reconstructing it post hoc" })),
			predictionStatus: Type.Optional(Type.Union([
				Type.Literal("preregistered"),
				Type.Literal("recorded_before_observation"),
				Type.Literal("not_recorded"),
				Type.Literal("not_applicable"),
				Type.Literal("unspecified"),
			], { description: "Provenance of the prediction; omitted prediction defaults to not_recorded" })),
			evidenceMode: Type.Optional(Type.Union([
				Type.Literal("confirmatory"),
				Type.Literal("exploratory"),
				Type.Literal("diagnostic"),
				Type.Literal("validity_failure"),
			], { description: "How this observation may update claims; inferred conservatively when omitted" })),
			registrationRef: Type.Optional(Type.String({ description: "Frozen registration or exact prior source of an ex-ante prediction; required for preregistered" })),
			validityChecks: Type.Optional(Type.Array(Type.String(), { description: "Checks actually performed to establish interpretability; required when validityJudgment=valid" })),
			observation: Type.String({ maxLength: 1600, description: "Decision-carrying observations and numbers, separated from interpretation; link detailed evidence without truncating the original" }),
			validityJudgment: Type.Union([Type.Literal("valid"), Type.Literal("invalid"), Type.Literal("inconclusive")], { description: "Whether the run can update the research hypothesis" }),
			conclusion: Type.String({ maxLength: 1200, description: "How the observation updates the hypothesis or decision, including material limitations" }),
			nextStep: Type.Optional(Type.String({ maxLength: 600, description: "Next highest-information action, if one is actually known" })),
			runId: Type.Optional(Type.String({ description: "External training/evaluation run identifier, if any" })),
			runGitCommit: Type.Optional(Type.String({ description: "Git commit of the code that actually produced the run; do not substitute the record-time HEAD" })),
			artifacts: Type.Optional(Type.Array(Type.String(), { maxItems: 12, description: "At most 12 concise paths or URLs to already-existing canonical evidence; never enumerate raw files" })),
			// ACP omits the entire tool if a map uses patternProperties (Type.Record).
			metrics: Type.Optional(Type.Unsafe<Record<string, number | string>>(Type.Object({}, {
				additionalProperties: Type.Union([Type.Number(), Type.String()]),
				description: 'Optional structured scalar metrics actually observed in this experiment (e.g. {"accuracy": 0.842, "val_loss": 0.193}). Omit when no quantitative metrics were measured; never invent numbers.',
			}))),
			trackRef: Type.Optional(Type.String({ description: "Exact Runtime research-track provenance when this result belongs to a non-current route" })),
			idempotencyKey: Type.Optional(Type.String({ description: "Stable caller key for safe retries; runId plus question is used when available" })),
		}),

		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const prediction = String(params.prediction ?? "").trim();
			let predictionStatus: PredictionStatus = params.predictionStatus ?? (prediction ? "unspecified" : "not_recorded");
			if (!prediction && predictionStatus === "unspecified") predictionStatus = "not_recorded";
			const hypothesis = String(params.hypothesis ?? "").trim();
			const registrationRef = String(params.registrationRef ?? "").trim() || undefined;
			const validityChecks = (params.validityChecks ?? []).map((item) => String(item).trim()).filter(Boolean);
			const nextStep = String(params.nextStep ?? "").trim();
			const runId = String(params.runId ?? "").trim() || undefined;
			const runGitCommit = String(params.runGitCommit ?? "").trim() || undefined;
			const artifacts = (params.artifacts ?? []).map((item) => String(item).trim()).filter(Boolean);
			const metrics = sanitizeMetrics(params.metrics);
			const evidenceMode: EvidenceMode = params.evidenceMode
				?? (params.validityJudgment === "invalid"
					? "validity_failure"
					: prediction && ["preregistered", "recorded_before_observation"].includes(predictionStatus)
						? "confirmatory"
						: "exploratory");

			if (!prediction && ["preregistered", "recorded_before_observation"].includes(predictionStatus)) {
				throw new Error(`prediction is required when predictionStatus=${predictionStatus}`);
			}
			if (prediction && ["not_recorded", "not_applicable"].includes(predictionStatus)) {
				throw new Error(`prediction must be omitted when predictionStatus=${predictionStatus}`);
			}
			if (predictionStatus === "preregistered" && !registrationRef) {
				throw new Error("registrationRef is required when predictionStatus=preregistered");
			}
			if (evidenceMode === "confirmatory") {
				if (!hypothesis) throw new Error("hypothesis is required when evidenceMode=confirmatory");
				if (!prediction || !["preregistered", "recorded_before_observation"].includes(predictionStatus)) {
					throw new Error("confirmatory evidence requires an observation-before prediction and matching predictionStatus");
				}
			}
			if (evidenceMode === "validity_failure" && params.validityJudgment === "valid") {
				throw new Error("evidenceMode=validity_failure cannot have validityJudgment=valid");
			}
			if (params.validityJudgment === "valid" && !validityChecks.length) {
				throw new Error("at least one actual validity check is required when validityJudgment=valid");
			}

			const runtime = await resolveResearchRuntime(ctx.cwd);
			const snapshot = await readRuntimeSnapshot(runtime);
			const graph=buildFrontier(snapshot,runtime);
			const resolved=resolveEvidenceQuestion(params.question,graph);
			const alsoAffects = typeof params.question === "object" && Array.isArray(params.question.alsoAffects)
				? params.question.alsoAffects
				: [];
			if ((resolved.frontierRef || alsoAffects.length) && runtimeSessionInheritancePolicy(ctx.sessionManager.getBranch(),snapshot,ctx.sessionManager.getSessionId())==="clean")
				throw Error("Inherit project context before linking an experiment.");
			for (const item of alsoAffects) findQuestion(graph, item.ref);
			if (resolved.trackRef && params.trackRef && resolved.trackRef!==params.trackRef) throw Error("Experiment belongs to another research track");
			const route = resolveRuntimeResearchTrack(snapshot, params.trackRef ?? resolved.trackRef);
			const receipt=async (id:string,duplicate=false) => {
				const ref=resolved.frontierRef;
				if(!ref) return graph.nodes.some(n=>n.active) ? "\nUnlinked evidence. If it bears on a live question, use research_frontier(revise) with link:{id:'"+id+"', role:'test' or 'context'}." : "";
				try {
					let next=buildFrontier(await readRuntimeSnapshot(runtime),runtime);
					const target=findQuestion(next,ref);
					const changesByTrack = new Map<string, Array<{ ref: string; link: { id: string; role: string } }>>();
					const seenTargets = new Set<string>();
					const queueLink = (targetNode: any, role: string) => {
						if (seenTargets.has(targetNode.id) || targetNode.links.some((x: any) => x.id === id)) return;
						seenTargets.add(targetNode.id);
						const list = changesByTrack.get(targetNode.trackRef) ?? [];
						list.push({ ref: targetNode.id, link: { id, role } });
						changesByTrack.set(targetNode.trackRef, list);
					};
					if (duplicate && !target.links.some((x: any) => x.id === id)) {
						queueLink(target, "test");
					} else {
						seenTargets.add(target.id);
					}
					for (const item of alsoAffects) {
						const secTarget = findQuestion(next, item.ref);
						queueLink(secTarget, item.role ?? "context");
					}
					if (changesByTrack.size) {
						for (const [trackRef, changes] of changesByTrack) {
							await changeResearchFrontier(runtime, { action: "revise", trackRef, changes },
								{ sessionId: ctx.sessionManager.getSessionId(), toolCallId });
						}
						next=buildFrontier(await readRuntimeSnapshot(runtime),runtime);
					} else if (duplicate) return "";
					return "\n"+frontierSummary(next,{ref,limit:5});
				} catch(error){ return "\nExperiment saved, frontier link needs inspection: "+String(error); }
			};
			const ledgerDir = join(ctx.cwd, CONFIG_DIR_NAME, "research");
			const ledgerPath = runtime.branchId ? runtime.ledgerPath : join(ledgerDir, "experiments.jsonl");
			const sessionId = ctx.sessionManager.getSessionId();
			const baseRecord = {
				question: resolved.question,
				...(resolved.frontierRef ? {frontierRef:resolved.frontierRef} : {}),
				hypothesis,
				intervention: String(params.intervention).trim(),
				prediction,
				predictionStatus,
				evidenceMode,
				registrationRef,
				validityChecks,
				observation: String(params.observation).trim(),
				validityJudgment: params.validityJudgment,
				conclusion: String(params.conclusion).trim(),
				nextStep,
				runId,
				runGitCommit,
				artifacts,
				...(metrics ? { metrics } : {}),
				trackRef: route.trackRef,
				trackLabel: route.trackLabel,
			};
			const fingerprint = contentFingerprint(baseRecord);
			const explicitIdempotencyKey = String(params.idempotencyKey ?? "").trim();
			const idempotencySeed = explicitIdempotencyKey
				? `explicit:${explicitIdempotencyKey}`
				: runId
					? `run:${route.trackRef}:${runId}:${baseRecord.question}`
					: `tool:${sessionId}:${toolCallId}`;
			const idempotencyKeyHash = sha256(idempotencySeed);
			const id = `exp-${idempotencyKeyHash.slice(0, 24)}`;
			const existingRecords = runtime.branchId ? snapshot.evidence : await readLedgerRecords(ledgerPath);
			let existing = existingRecords.find((item) => item.id === id);
			if (!existing && !explicitIdempotencyKey && !runId) {
				existing = existingRecords.find((item) => item.contentFingerprint === fingerprint || (!item.contentFingerprint && contentFingerprint(item) === fingerprint));
			}
			if (existing) {
				const existingFingerprint = existing.contentFingerprint || contentFingerprint(existing);
				if (existingFingerprint !== fingerprint) {
					throw new Error(`record_experiment idempotency conflict for ${existing.id}; use a distinct idempotencyKey for a new scientific record`);
				}
				await recordRuntimeEvidence(runtime, {
					...existing, contentFingerprint: existingFingerprint,
					source: { workspaceRoot: ctx.cwd, ledgerPath, sessionId: existing.sessionId ?? sessionId },
				}, { sessionId });
				return {
					content: [{ type: "text", text: `Experiment ${existing.id} was already recorded; no duplicate ledger or Session entry was created.` + await receipt(existing.id,true) }],
					details: { ...existing, runtimeMirrored: true, duplicateSkipped: true },
				};
			}

			const recordedAtGit = await getGitIdentity(ctx.cwd, signal);
			const record: ExperimentRecord = {
				id,
				timestamp: new Date().toISOString(),
				...baseRecord,
				idempotencyKeyHash,
				contentFingerprint: fingerprint,
				sessionId,
				sessionFile: ctx.sessionManager.getSessionFile(),
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				recordedAtGit,
			};

			if (runtime.branchId) {
				const event = await recordRuntimeEvidence(runtime, {
					...record, source: { workspaceRoot: runtime.workspaceRoot, ledgerPath, sessionId },
				});
				if (!event.duplicate) {
					pi.appendEntry<ExperimentRecord>("research-experiment", record);
					try {
						if (shouldCaptureExperiment(record)) {
							const policy = resolveTwinProjectPolicy(HARNESS_ROOT, { cwd: runtime.workspaceRoot || ctx.cwd });
							if (policy?.canCapture) {
								const isFailure = record.validityJudgment === "invalid" || record.evidenceMode === "validity_failure";
								const signalText = [record.question, record.observation, record.conclusion].filter(Boolean).join("\n");
								await captureTwinSignal(policy.root, {
									kind: isFailure ? "validity_failure" : "experiment",
									proposer: "experiment",
									source: "record_experiment",
									highTension: isFailure,
									projectKey: runtime.projectKey,
									projectName: basename(runtime.workspaceRoot || ctx.cwd),
									branchName: runtime.branchName ?? undefined,
									workspaceRoot: runtime.workspaceRoot || ctx.cwd,
									pointer: `exp:${runtime.projectKey}:${record.id}`,
									refs: [`exp:${runtime.projectKey}:${record.id}`],
									text: signalText,
								});
								await evaluateTwinStaleness(policy.root, {
									eventKind: isFailure ? "validity_failure" : "experiment",
									projectKey: runtime.projectKey,
									projectName: basename(runtime.workspaceRoot || ctx.cwd),
									text: signalText,
									ref: `exp:${runtime.projectKey}:${record.id}`,
								});
							}
						}
					} catch {
						// Twin capture must never affect experiment recording.
					}
				}
				return {
					content: [{ type: "text", text: `Recorded ${id} in research branch ${runtime.branchName}.` + await receipt(id,event.duplicate === true) }],
					details: { ...record, branchId: runtime.branchId, duplicateSkipped: event.duplicate === true },
				};
			}
			await mkdir(ledgerDir, { recursive: true });
			await appendFile(ledgerPath, `${JSON.stringify(record)}\n`, "utf8");
			pi.appendEntry<ExperimentRecord>("research-experiment", record);
			let runtimeWarning: string | undefined;
			try {
				await recordRuntimeEvidence(runtime, {
					...record,
					source: { workspaceRoot: ctx.cwd, ledgerPath, sessionId: record.sessionId },
				});
			} catch (error) {
				runtimeWarning = error instanceof Error ? error.message : String(error);
			}
			try {
				if (shouldCaptureExperiment(record)) {
					const policy = resolveTwinProjectPolicy(HARNESS_ROOT, { cwd: runtime?.workspaceRoot || ctx.cwd });
					if (policy?.canCapture) {
						const isFailure = record.validityJudgment === "invalid" || record.evidenceMode === "validity_failure";
						const signalText = [record.question, record.observation, record.conclusion].filter(Boolean).join("\n");
						await captureTwinSignal(policy.root, {
							kind: isFailure ? "validity_failure" : "experiment",
							proposer: "experiment",
							source: "record_experiment",
							highTension: isFailure,
							projectKey: runtime.projectKey,
							projectName: basename(runtime.workspaceRoot || ctx.cwd),
							branchName: runtime.branchName ?? undefined,
							workspaceRoot: runtime?.workspaceRoot || ctx.cwd,
							pointer: `exp:${runtime.projectKey}:${record.id}`,
							refs: [`exp:${runtime.projectKey}:${record.id}`],
							text: signalText,
						});
						await evaluateTwinStaleness(policy.root, {
							eventKind: isFailure ? "validity_failure" : "experiment",
							projectKey: runtime.projectKey,
							projectName: basename(runtime.workspaceRoot || ctx.cwd),
							text: signalText,
							ref: `exp:${runtime.projectKey}:${record.id}`,
						});
					}
				}
			} catch {
				// Twin capture must never affect experiment recording.
			}

			return {
				content: [{ type: "text", text: `Recorded ${id} in the canonical lightweight ledger ${join(CONFIG_DIR_NAME, "research", "experiments.jsonl")}; no duplicate Markdown or artifact copy is needed.${runtimeWarning ? ` Project Runtime mirror warning: ${runtimeWarning}` : ""}` + (runtimeWarning ? "" : await receipt(id)) }],
				details: { ...record, runtimeMirrored: !runtimeWarning, runtimeWarning, duplicateSkipped: false },
			};
		},
	});
}
