import { buildFrontier, frontierSummary } from "../lib/research-frontier.mjs";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	buildSessionProjection,
	convertToLlm,
	estimateTokens,
	serializeConversation,
} from "@earendil-works/pi-coding-agent";
import {
	buildResearchCompactionDetails,
	buildResearchCompactionPrompt,
	collectResearchEvidence,
	mergeProjectRuntimeEvidence,
	normalizeResearchState,
	parseResearchCompactionResponse,
	RESEARCH_COMPACTION_SYSTEM_PROMPT,
	RESEARCH_SUMMARY_MAX_TOKENS,
	renderResearchSummary,
	RESEARCH_COMPACTION_KIND,
	RESEARCH_COMPACTION_VERSION,
	RESEARCH_STATE_TOOL,
	selectResearchCompactionPolicy,
} from "../lib/research-compact.mjs";
import { readRuntimeSnapshot, resolveResearchRuntime, runtimeResearchTrack, runtimeSessionInheritancePolicy } from "../lib/research-runtime.mjs";
import { researchCompactionThresholds } from "../lib/research-compaction-policy.mjs";
import { DEFAULT_WORKSTREAM_ID, resolveSessionWorkstream } from "../lib/research-workstreams.mjs";

import { reserveRuntimeCompaction } from "../lib/runtime-compaction-gate.mjs";

import { acpContextUsage } from "../lib/acp-context-usage.mjs";

function contextUsage(ctx: ExtensionContext) {
	return ctx.sessionManager?.buildSessionProjection ? acpContextUsage(ctx) ?? ctx.getContextUsage() : ctx.getContextUsage();
}

function fileLists(fileOps: { read: Set<string>; written: Set<string>; edited: Set<string> }) {
	const modified = new Set([...fileOps.written, ...fileOps.edited]);
	return {
		read: [...fileOps.read].filter((path) => !modified.has(path)),
		modified: [...modified],
	};
}

export { researchCompactionThresholds };

export default function (pi: ExtensionAPI) {
	let compactionRunning = false;
	let releaseCompaction: (() => void) | undefined;
	let compactTimer: ReturnType<typeof setTimeout> | undefined;
	let scheduledCompaction: "soft" | "hard" | undefined;

	const markAcpEstimate = (ctx: ExtensionContext, provider?: string) => {
		if (ctx.hasUI) ctx.ui.setStatus("acp-context-estimate", provider === "antigravity-acp" ? "ACP context: estimated" : undefined);
	};
	pi.on("model_select", (event, ctx) => markAcpEstimate(ctx, event.model.provider));

	pi.on("session_start", (_event, ctx) => {
		markAcpEstimate(ctx, ctx.model?.provider);
		if (compactTimer) clearTimeout(compactTimer);
		compactTimer = undefined;
		releaseCompaction?.();
		releaseCompaction = undefined;
		compactionRunning = false;
		scheduledCompaction = undefined;
	});

	pi.on("session_compact", () => {
		// Native Pi emits this before it clears its compaction state.
		// Release the automatic reservation only from onComplete/onError.
		scheduledCompaction = undefined;
	});

	pi.on("session_shutdown", () => {
		if (compactTimer) clearTimeout(compactTimer);
		compactTimer = undefined;
		releaseCompaction?.();
		releaseCompaction = undefined;
		compactionRunning = false;
		scheduledCompaction = undefined;
	});

	pi.on("turn_end", (_event, ctx) => {
		const usage = contextUsage(ctx);
		const thresholds = researchCompactionThresholds(ctx.model);
		if (compactionRunning) return;
		if (!usage || usage.tokens === null || usage.tokens < thresholds.softTokens) {
			scheduledCompaction = undefined;
			return;
		}

		const trigger = usage.tokens >= thresholds.hardTokens ? "hard" : "soft";
		if (scheduledCompaction && (scheduledCompaction === "hard" || trigger === "soft")) return;
		scheduledCompaction = trigger;
		if (ctx.hasUI) {
			ctx.ui.notify(
				`Research ${trigger} compaction scheduled after the current run settles: ${usage.tokens.toLocaleString()} context tokens.`,
				trigger === "hard" ? "warning" : "info",
			);
		}
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (!scheduledCompaction || compactionRunning) return;
		const release = reserveRuntimeCompaction(ctx);
		compactionRunning = true;
		releaseCompaction = release;
		// Leave agent_settled before invoking the native manual interface. Other
		// extensions may already have queued a continuation at this boundary.
		compactTimer = setTimeout(() => {
			compactTimer = undefined;
			const finish = () => {
				release?.();
				if (releaseCompaction === release) {
					releaseCompaction = undefined;
					compactionRunning = false;
				}
			};
			try {
				if (!ctx.isIdle() || ctx.hasPendingMessages()) {
					// Keep the request for the next settle; never abort a new run.
					finish();
					return;
				}
				scheduledCompaction = undefined;
				// A native ACP compaction or model switch can lower context pressure
				// after a tool turn scheduled this request. Use the settled context.
				const usage = contextUsage(ctx);
				const thresholds = researchCompactionThresholds(ctx.model);
				if (!usage || usage.tokens === null || usage.tokens < thresholds.softTokens) {
					finish();
					return;
				}
				const trigger = usage.tokens >= thresholds.hardTokens ? "hard" : "soft";
				ctx.compact({
					customInstructions: `Automatic research ${trigger} compaction at ${usage.tokens} context tokens.`,
					onComplete: finish,
					onError: (error) => {
						finish();
						if (ctx.hasUI) ctx.ui.notify(`Research compaction failed: ${error.message}`, "warning");
					},
				});
			} catch (error) {
				finish();
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Research compaction failed: ${error instanceof Error ? error.message : String(error)}`,
						"warning",
					);
				}
			}
		}, 0);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const acpUsage = acpContextUsage(ctx);
		if (acpUsage) event.preparation.tokensBefore = acpUsage.tokens;
		if (!ctx.model) {
			ctx.ui.notify("Research compaction could not resolve the active model; falling back to Pi compaction.", "warning");
			return;
		}

		const { branchEntries, customInstructions, reason, signal } = event;
		try {
			const runtimeScope = await resolveResearchRuntime(ctx.cwd);
			const runtimeSnapshot = await readRuntimeSnapshot(runtimeScope);
			const inheritancePolicy = runtimeSessionInheritancePolicy(branchEntries, runtimeSnapshot, ctx.sessionManager.getSessionId());
			const projectRevision = runtimeSnapshot.revision;
			// Pi 1.0 prepares the canonical projection, including context edits,
			// prior compaction boundaries, and nested tool file operations. Re-slicing
			// raw entries here would reintroduce omitted/replaced messages.
			const preparation = event.preparation;
			const policy = selectResearchCompactionPolicy(branchEntries, preparation.settings.keepRecentTokens);
			const thresholds = researchCompactionThresholds(ctx.model);
			policy.softTriggerTokens = thresholds.softTokens;
			policy.hardTriggerTokens = thresholds.hardTokens;
			const sessionId = ctx.sessionManager.getSessionId();
			const workstreamId = resolveSessionWorkstream(branchEntries);
			const sessionEvidence = collectResearchEvidence(branchEntries, sessionId, preparation.firstKeptEntryId, {
				inheritancePolicy,
				projectedEntries: buildSessionProjection(branchEntries).entries,
				workstreamId,
			});
			const evidence = inheritancePolicy === "clean"
				? sessionEvidence
				: mergeProjectRuntimeEvidence(sessionEvidence, runtimeSnapshot, { workstreamId });
			const latestCompactionBelongsToOtherWorkstream = Boolean(
				evidence.latestCompactionWorkstreamId && evidence.latestCompactionWorkstreamId !== workstreamId,
			);
			const latestCompaction = [...branchEntries].reverse().find((entry) => entry.type === "compaction");
			const independentSessionSummary = inheritancePolicy === "project"
				&& !latestCompactionBelongsToOtherWorkstream
				&& latestCompaction?.type === "compaction"
				&& latestCompaction.details?.kind === RESEARCH_COMPACTION_KIND
				&& latestCompaction.details?.version === RESEARCH_COMPACTION_VERSION
				&& ["clean", "analysis"].includes(latestCompaction.details?.inheritancePolicy)
					? preparation.previousSummary
					: undefined;
			const conversationText = serializeConversation(
				convertToLlm([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]),
			);
			const selectedTransitions = inheritancePolicy === "clean" ? [] : runtimeSnapshot.transitions?.slice(-4) ?? [];
			const activeTrackRef = inheritancePolicy === "clean" ? null : runtimeResearchTrack(runtimeSnapshot).ref;
			const open = inheritancePolicy==="project" ? frontierSummary(buildFrontier(runtimeSnapshot,runtimeScope), {limit:10}) : "";
			const prompt = buildResearchCompactionPrompt({
				conversationText,
				previousState: evidence.previousState,
				legacyPreviousSummary: evidence.previousState || latestCompactionBelongsToOtherWorkstream
					? undefined
					: preparation.previousSummary,
				independentSessionSummary,
				experiments: evidence.experiments,
				checkpoints: evidence.checkpoints,
				activeTrackRef,
				sourceCatalog: evidence.sourceCatalog,
				sourceCatalogCount: evidence.sourceCatalogCount,
				projectTransitions: selectedTransitions,
				projectTransitionCount: inheritancePolicy === "clean" ? 0 : runtimeSnapshot.transitions?.length ?? 0,
				workstreamId,
				customInstructions,
			}) + (open ? "\nIndependent persistent question graph. Preserve alternatives and conditions. Do not rewrite them as a single nextExperiment or as authorized work.\n"+open : "");

			ctx.ui.notify(
				`Research compaction #${policy.ordinal}${inheritancePolicy === "clean" ? " (clean Session, no Project inheritance)" : inheritancePolicy === "analysis" ? " (Analysis Session, Project read-only)" : ""}: ${preparation.tokensBefore.toLocaleString()} tokens, keeping ~${policy.keepRecentTokens.toLocaleString()} recent tokens, ${evidence.experiments.length} experiment record(s).`,
				"info",
			);

			const requestState = async (requestPrompt: string) => await ctx.modelRegistry.complete(
				ctx.model,
					{
						systemPrompt: RESEARCH_COMPACTION_SYSTEM_PROMPT,
						messages: [
						{
							role: "user",
							content: [{ type: "text", text: requestPrompt }],
							timestamp: Date.now(),
						},
					],
					tools: [RESEARCH_STATE_TOOL],
				},
				{
					maxTokens: Math.min(RESEARCH_SUMMARY_MAX_TOKENS, ctx.model.maxTokens || RESEARCH_SUMMARY_MAX_TOKENS),
					toolChoice: ctx.model.api === "openai-completions"
						? { type: "function", function: { name: RESEARCH_STATE_TOOL.name } }
						: undefined,
					signal,
						cacheRetention: "short",
					sessionId: randomUUID(),
				},
			);
			let response = await requestState(prompt);
			let parsed;
			try {
				parsed = parseResearchCompactionResponse(response.content);
			} catch (firstError) {
				if (response.stopReason !== "length") {
					throw new Error(`${firstError instanceof Error ? firstError.message : String(firstError)} (stopReason=${response.stopReason})`);
				}
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Research compaction output reached its ${RESEARCH_SUMMARY_MAX_TOKENS.toLocaleString()}-token cap; retrying once with a minimal-state instruction.`,
						"warning",
					);
				}
				response = await requestState(
					`${prompt}\n\nRECOVERY: The previous structured response was truncated. Return a minimal state well below the target budget. Keep only decision-relevant hypotheses, observations, provenance, and the next discriminating experiment; do not elaborate.`,
				);
				try {
					parsed = parseResearchCompactionResponse(response.content);
				} catch (retryError) {
					throw new Error(`${retryError instanceof Error ? retryError.message : String(retryError)} (stopReason=${response.stopReason}, after one bounded retry)`);
				}
			}
			const normalized = normalizeResearchState(parsed.state, evidence);
			const validationWarnings = [
				...parsed.repairs.map((repair) => `Conservatively repaired compaction JSON syntax: ${repair}.`),
				...normalized.warnings,
			];
			const files = fileLists(preparation.fileOps);
			const summary = renderResearchSummary(normalized.state, evidence, files);
			const details = buildResearchCompactionDetails({
				state: normalized.state,
				evidence,
				warnings: validationWarnings,
				sessionId,
				reason,
				tokensBefore: preparation.tokensBefore,
				fileOps: files,
				policy,
				projectRevision,
				inheritancePolicy,
				workstreamId,
			});

			if (validationWarnings.length) {
				ctx.ui.notify(
					`Research compaction retained the summary with ${validationWarnings.length} validation warning(s).`,
					"warning",
				);
			}
			return {
				compaction: {
					summary,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					usage: response.usage,
					details,
				},
			};
		} catch (error) {
			if (!signal.aborted) {
				ctx.ui.notify(
					`Research compaction failed; falling back to Pi compaction: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
			}
			return;
		}
	});

	pi.registerCommand("research-state", {
		description: "Inspect the latest structured research compaction state",
		handler: async (_args, ctx) => {
			const latest = [...ctx.sessionManager.getBranch()]
				.reverse()
				.find(
					(entry) =>
						entry.type === "compaction" &&
						entry.details?.kind === RESEARCH_COMPACTION_KIND &&
						entry.details?.version === RESEARCH_COMPACTION_VERSION,
				);
			if (!latest || latest.type !== "compaction") {
				ctx.ui.notify("This session has no structured research compaction yet.", "info");
				return;
			}
			const state = latest.details.researchState;
			const hypotheses = Array.isArray(state?.hypotheses)
				? state.hypotheses.map((item: { id?: string; status?: string; statement?: string }) => `${item.id} [${item.status}] ${item.statement}`).join("\n")
				: "No hypotheses recorded.";
			ctx.ui.notify(
				`Question: ${state?.researchQuestion || "unknown"}\nClaim: ${state?.currentClaim || "unknown"}\n${hypotheses}`,
				"info",
			);
		},
	});
}
