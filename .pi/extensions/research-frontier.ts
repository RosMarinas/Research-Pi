import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { resolveTwinProjectPolicy } from "../lib/companion-settings.mjs";
import { captureTwinSignal } from "../lib/companion-twin.mjs";
import {
	buildFrontier,
	findQuestion,
	frontierSummary,
	priorDesigns,
	readScopedActiveWatches,
} from "../lib/research-frontier.mjs";
import { resolveResearchPiPaths } from "../lib/runtime-paths.mjs";
import {
	readRuntimeSnapshot,
	resolveResearchRuntime,
	runtimeSessionInheritancePolicy,
	changeResearchFrontier,
	runtimeActorAttachment,
	RESEARCH_LEADER_ACTOR_ID,
} from "../lib/research-runtime.mjs";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const text = Type.String({ minLength: 1, maxLength: 600 });
const ref = Type.String({ minLength: 1, maxLength: 80 });
const refs = Type.Array(text, { maxItems: 12 });
const invariantField = Type.Optional(
	Type.Union(
		[
			Type.Boolean(),
			text,
			Type.Object({ kind: Type.Literal("user_rule"), entryId: ref, quote: text }, { additionalProperties: false }),
			Type.Object({ kind: Type.Literal("experiment"), evidenceId: ref }, { additionalProperties: false }),
		],
		{
			description:
				"Text or true (reuse why) pins a project-local Leader judgment. Only cite user_rule with an exact user quote and entryId, or experiment with a valid evidenceId. False unpins.",
		},
	),
);
const details = {
	test: Type.Optional(text),
	revisitOn: Type.Optional(
		Type.Array(Type.Object({ ref, when: text }), {
			maxItems: 10,
			description: "Reconsider this question when evidence arrives on a sibling key or prior ref. Never auto-launch.",
		}),
	),
	sourceRefs: Type.Optional(refs),
	hypothesisRefs: Type.Optional(
		Type.Array(ref, { maxItems: 8, description: "Existing ProjectState hypothesis IDs only. Omit for open questions." }),
	),
	invariant: invariantField,
};
const parameters = Type.Object({
	action: Type.Union([Type.Literal("plan"), Type.Literal("view"), Type.Literal("revise")]),
	question: Type.Optional(text),
	parent: Type.Optional(ref),
	adopt: Type.Optional(
		Type.Array(ref, {
			maxItems: 16,
			description: "Existing question or provisional design IDs to re-parent under this new planned question",
		}),
	),
	why: Type.Optional(text),
	invariant: invariantField,
	ref: Type.Optional(ref),
	offset: Type.Optional(Type.Integer({ minimum: 0 })),
	trackRef: Type.Optional(text),
	sourceRefs: Type.Optional(refs),
	directions: Type.Optional(Type.Array(Type.Object({ key: ref, question: text, ...details }), { maxItems: 16 })),
	changes: Type.Optional(
		Type.Array(
			Type.Object({
				ref: Type.Optional(ref),
				key: Type.Optional(ref),
				version: Type.Optional(Type.Integer()),
				question: Type.Optional(text),
				...details,
				parent: Type.Optional(Type.Union([ref, Type.Null()])),
				mergeInto: Type.Optional(ref),
				disposition: Type.Optional(Type.Union(["open", "defer", "closed", "cancelled"].map((x) => Type.Literal(x)))),
				why: Type.Optional(text),
				reviewed: Type.Optional(refs),
				origin: Type.Optional(text),
				link: Type.Optional(
					Type.Object({
						id: text,
						role: Type.Union(["test", "context", "origin", "unlink"].map((x) => Type.Literal(x))),
					}),
				),
			}),
			{ maxItems: 24 },
		),
	),
});

export function pinSignal(edit: any, runtime: any) {
	const source = edit.invariantSource;
	if (!edit.invariant || !["user_rule", "experiment"].includes(source?.kind)) return null;
	const pointer = `frontier:${runtime.projectKey}:${edit.id}`;
	const user = source.kind === "user_rule";
	return {
		kind: source.kind,
		proposer: user ? "user" : "experiment",
		source: "research_frontier",
		projectKey: runtime.projectKey,
		projectName: basename(runtime.workspaceRoot),
		branchName: runtime.branchName ?? undefined,
		workspaceRoot: runtime.workspaceRoot,
		pointer,
		refs: [pointer, user ? `user:${source.sessionId}:${source.entryId}` : source.evidenceId],
		...(user ? { quote: edit.invariant } : {}),
		text: user || !source.evidenceMode ? edit.invariant : `[${source.evidenceMode}] ${edit.invariant}`,
	};
}

export default function researchFrontier(pi: ExtensionAPI) {
	pi.registerTool({
		name: "research_frontier",
		label: "Research frontier",
		description:
			"Publish a research proposal once (plan with question and directions), inspect live questions including waiting alternatives (view, optional ref), or revise only changed decisions. Proposals are not evidence, authority or dispatch. Use returned IDs in subagent.experiment.ref and record_experiment.question.ref.",
		promptSnippet: "Present a branching proposal, inspect work and evidence, or revise open research questions",
		promptGuidelines: [
			"When proposing independent research directions, use plan with short local keys and include conditional options with revisitOn. This is the visible proposal. Explain tradeoffs in your answer. Ordinary work needs no plan.",
			"revise takes changes: use ref and version to update, omit ref to add a new question with optional parent or origin experiment ID. Set parent:null to detach. State why for defer, closed or cancelled. If work depends on a different result than before, update revisitOn. Cite reviewed experiment IDs and why when deciding. Link earlier evidence by id only when grounded.",
		],
		parameters,
		executionMode: "sequential",
		async execute(toolCallId, args, _signal, _onUpdate, ctx) {
			const runtime = await resolveResearchRuntime(ctx.cwd);
			const snapshot = await readRuntimeSnapshot(runtime);
			const entries = ctx.sessionManager.getBranch();
			const sessionId = ctx.sessionManager.getSessionId();
			if (runtimeSessionInheritancePolicy(entries, snapshot, sessionId) === "clean")
				throw Error("Clean session. Use /runtime inherit before accessing the project frontier.");
			if (args.action === "view") {
				const stateRoot = resolveResearchPiPaths({ harnessRoot: HARNESS_ROOT }).stateRoot;
				const watches = await readScopedActiveWatches(stateRoot, runtime);
				const graph = buildFrontier(snapshot, runtime, { watches });
				const node = args.ref ? findQuestion(graph, args.ref) : null;
				const summary = frontierSummary(graph, { ref: args.ref, limit: 16, details: true, offset: args.offset ?? 0 });
				const fallback = !graph.nodes.length
					? [
							...(await priorDesigns(snapshot, runtime)).map((p) => p.id + " (prior design only) " + p.question),
							snapshot.projectState?.state?.nextExperiment
								? "Prior proposal, reconcile with recent findings: " +
									JSON.stringify(snapshot.projectState.state.nextExperiment)
								: "",
							...snapshot.evidence
								.filter(
									(e) =>
										runtime.branchId ||
										(e.source?.workspaceKey
											? e.source.workspaceKey === runtime.workspaceKey
											: e.source?.workspaceRoot === runtime.workspaceRoot),
								)
								.slice(-4)
								.map((e) => e.id + " (unlinked) " + e.question),
						]
							.filter(Boolean)
							.join("\n")
					: "";
				const body = node
					? [
							summary,
							JSON.stringify({
								version: node.version,
								invariant: node.invariant,
								invariantSource: node.invariantSource,
								sources: node.sources,
								history: node.history.slice(-6),
								jobs: node.jobs.slice(-6),
								watches: node.watches.slice(-6),
								evidence: node.evidence.slice(-8),
							}),
						].join("\n")
					: summary || fallback;
				return {
					content: [{ type: "text", text: body || "No open questions yet. Existing experiment records remain available." }],
					details: { version: graph.version },
				};
			}
			const user = entries.findLast((e: any) => e?.message?.role === "user");
			const attachmentEpoch = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, sessionId)?.epoch;
			const change = await changeResearchFrontier(
				runtime,
				args,
				{
					sessionId,
					attachmentEpoch,
					toolCallId,
					entryId: user?.id,
					leafId: ctx.sessionManager.getLeafId?.(),
				},
				entries,
			);
			const stateRoot = resolveResearchPiPaths({ harnessRoot: HARNESS_ROOT }).stateRoot;
			const watches = await readScopedActiveWatches(stateRoot, runtime);
			const graph = buildFrontier(await readRuntimeSnapshot(runtime), runtime, { watches });
			const signals = change.edits.map((edit: any) => pinSignal(edit, runtime)).filter(Boolean);
			if (signals.length) {
				try {
					const policy = resolveTwinProjectPolicy(HARNESS_ROOT, { cwd: runtime.workspaceRoot || ctx.cwd });
					if (policy?.canCapture) {
						for (const signal of signals) await captureTwinSignal(policy.root, signal);
					}
				} catch {
					// A Twin outage must not turn a committed project edit into a failed tool call.
				}
			}
			const aliases = Object.entries(change.aliases)
				.map(([a, id]) => a + "=" + id)
				.join("  ");
			const summary = change.edits
				.map((edit: any) => {
					const n = graph.nodes.find((item) => item.id === edit.id)!;
					return [
						`${n.id} v${n.version} [${n.status}] ${n.question}`,
						n.invariant ? `INVARIANT (${n.invariantSource?.kind ?? "leader"}) ${n.invariant}` : null,
						n.test,
						...n.revisitOn.map((d) => `等待 ${d.ref} · ${d.when}`),
						n.why,
					]
						.filter(Boolean)
						.join(" · ");
				})
				.join("\n");
			const card = [args.action === "plan" ? "研究提案" : "研究判断已更新", aliases, summary].filter(Boolean).join("\n");
			pi.appendEntry("research-frontier", { card, ref: change.edits[0].id });
			return {
				content: [{ type: "text", text: card }],
				details: { card, version: graph.version, aliases: change.aliases },
			};
		},
		renderResult(result, _options, theme) {
			const card = (result.details as any)?.card;
			return new Text(
				card ? theme.fg("accent", card) : result.content.map((x) => (x.type === "text" ? x.text : "")).join("\n"),
				0,
				0,
			);
		},
	});
}
