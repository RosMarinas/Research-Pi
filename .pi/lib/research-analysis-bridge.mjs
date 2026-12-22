import { join } from "node:path";
import { getGitSnapshot } from "./codex-jobs.mjs";
import { buildProjectView, readRecentExperiments, renderProjectView } from "./project-view.mjs";
import {
	RESEARCH_LEADER_ACTOR_ID,
	RUNTIME_MESSAGE_MAX_CHARS,
	createRuntimeMessage,
	ensureRuntimeActor,
	readRuntimeSnapshot,
	resolveResearchRuntime,
} from "./research-runtime.mjs";

export const CODEX_ANALYSIS_ACTOR_ID = "analysis:codex";
export const CODEX_ANALYSIS_HANDOFF_MAX_CHARS = RUNTIME_MESSAGE_MAX_CHARS;

export function normalizeCodexAnalysisHandoff(value) {
	const text = String(value ?? "").replace(/\r\n/g, "\n").trim();
	if (!text) throw new Error("An Analysis message is required");
	if (text.length > CODEX_ANALYSIS_HANDOFF_MAX_CHARS) {
		throw new Error(
			`Analysis message has ${text.length} characters. Split it into messages of at most ${CODEX_ANALYSIS_HANDOFF_MAX_CHARS} characters each. Nothing was queued.`,
		);
	}
	return text;
}

async function readAnalysisProjectView(cwd, options = {}) {
	const runtime = await resolveResearchRuntime(cwd, options);
	const [snapshot, git, experiments] = await Promise.all([
		readRuntimeSnapshot(runtime),
		getGitSnapshot(cwd),
		readRecentExperiments(join(runtime.workspaceRoot, ".pi", "research", "experiments.jsonl")),
	]);
	return buildProjectView({ runtime, snapshot, git, experiments });
}

export async function readMcpAnalysisContext(cwd) {
	const view = await readAnalysisProjectView(cwd);
	return { projectKey: view.projectKey, branchId: view.branchId, git: view.git,
		experiments: view.experiments.map(({ id, question, observation, conclusion, validityJudgment }) => ({ id, question, observation, conclusion, validityJudgment })),
		context: renderProjectView(view, { includeDirectedMessages: false }) };
}

export async function readCodexAnalysisContext(cwd, options = {}) {
	const view = await readAnalysisProjectView(cwd, options);
	return [
		"<research_pi_codex_analysis>",
		"Independent discussion context. Discuss and inspect without taking over the Research Pi Leader or treating new interpretations as evidence.",
		"Only when the user explicitly asks for delivery, use `pi analysis send`. Lead with the judgment and include the supporting evidence, uncertainty and next step in as much detail as needed.",
		renderProjectView(view, { includeDirectedMessages: false }),
		"</research_pi_codex_analysis>",
	].join("\n\n");
}

export async function queueCodexAnalysisHandoff(cwd, value, options = {}) {
	const body = normalizeCodexAnalysisHandoff(value);
	const runtime = await resolveResearchRuntime(cwd, options);
	const mcp = options.source === "mcp";
	const actorId = mcp ? "analysis:mcp" : CODEX_ANALYSIS_ACTOR_ID;
	await ensureRuntimeActor(runtime, {
		id: actorId,
		kind: "analysis",
		label: mcp ? "MCP Discussion" : "Codex Discussion",
		provider: mcp ? "mcp" : "codex",
		metadata: { interface: mcp ? "pi-mcp" : "pi-analysis" },
	});
	return await createRuntimeMessage(runtime, {
		type: "notify",
		from: actorId,
		to: RESEARCH_LEADER_ACTOR_ID,
		body,
		metadata: { kind: "analysis_handoff", source: mcp ? "mcp_discussion" : "codex_discussion" },
	});
}
