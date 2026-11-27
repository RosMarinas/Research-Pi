import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join, resolve } from "node:path";
import { subagentBelongsToWorkspace } from "../lib/runtime-subagents.mjs";
import { resolveResearchRuntime } from "../lib/research-runtime.mjs";
import { getSubagentRegistry } from "../lib/subagent-registry.mjs";

export default function subagentRunnersExtension(pi: ExtensionAPI) {
	const stateRoot = resolve(process.env.RESEARCH_PI_STATE_DIR ?? ".pi");
	const registry = getSubagentRegistry({
		stateRoot,
		coreCli: process.env.RESEARCH_PI_CORE_CLI,
		boundaryExtension: process.env.RESEARCH_PI_HARNESS_ROOT
			? join(process.env.RESEARCH_PI_HARNESS_ROOT, ".pi", "extensions", "project-boundary.ts")
			: undefined,
	});
	registry.ensureAdapters();
	let attachedSessionId: string | undefined;

	pi.on("session_start", async (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		attachedSessionId = sessionId;
		const runtime = await resolveResearchRuntime(ctx.cwd);
		await registry.manager.rehydrate({
			projectKey: runtime.projectKey,
			branchId: runtime.branchId,
			workspaceKey: runtime.workspaceKey,
			cwd: ctx.cwd,
		});
		const workspaceJobs = registry.manager.list().filter((job: any) =>
			job.residency !== "retired" && subagentBelongsToWorkspace(job, runtime),
		);
		for (const job of workspaceJobs) {
			if (!registry.runtimes.has(job.id)) registry.runtimes.set(job.id, runtime);
		}
		await registry.attachLeaderContext({ runtime, sessionId, ctx });
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const sessionId = ctx?.sessionManager?.getSessionId?.() ?? attachedSessionId;
		attachedSessionId = undefined;
		if (sessionId) registry.owners.releaseSession(sessionId);
		await registry.flushWriters();
	});
}
