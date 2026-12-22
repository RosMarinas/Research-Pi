import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCompletion, modelSettings } from "./companion-model.mjs";
import {
	TWIN_APPLY_SCHEMA_TEXT,
	TWIN_CONSOLIDATION_GUIDE,
	applyTwinEdits,
	claimPending,
	companionRoot,
	ensureTwinFiles,
	extractJsonObject,
	readTwinCore,
	releaseLease,
} from "./companion-twin.mjs";

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const HARNESS_ROOT = resolve(LIB_DIR, "../..");
const PI_BIN = resolve(HARNESS_ROOT, "bin", "pi.mjs");
const MIN_ATTEMPT_INTERVAL_MS = 6 * 3600_000;

function readAttemptTimeMs(root) {
	const file = join(root, "local-attempt.json");
	if (!existsSync(file)) return 0;
	try {
		const data = JSON.parse(readFileSync(file, "utf8"));
		const ms = Date.parse(data?.at ?? "");
		return Number.isFinite(ms) ? ms : 0;
	} catch {
		return 0;
	}
}

function writeAttemptTime(root, nowIso = new Date().toISOString()) {
	mkdirSync(root, { recursive: true, mode: 0o700 });
	writeFileSync(join(root, "local-attempt.json"), JSON.stringify({ at: nowIso }, null, 2) + "\n", { mode: 0o600 });
}

export async function isLocalConsolidationDue(root) {
	const rawHours = process.env.RESEARCH_PI_TWIN_LOCAL_AFTER_HOURS;
	const thresholdHours = rawHours === undefined || rawHours === "" ? 24 : Number(rawHours);
	if (!Number.isFinite(thresholdHours) || thresholdHours <= 0) return false;

	const peek = await claimPending(root, { peek: true });
	if (!peek || peek.pendingCount <= 0) return false;
	if (peek.lease) return false;

	const oldestMs = Date.parse(peek.oldestAt ?? "");
	if (!Number.isFinite(oldestMs)) return false;
	const nowMs = Date.now();
	if (nowMs - oldestMs < thresholdHours * 3600_000) return false;

	const lastAttemptMs = readAttemptTimeMs(root);
	if (lastAttemptMs > 0 && nowMs - lastAttemptMs < MIN_ATTEMPT_INTERVAL_MS) return false;

	return true;
}

export async function consolidateLocally(paths, { complete, settings, limit = 40, ifDue = false } = {}) {
	const root = companionRoot(paths);
	ensureTwinFiles(root);

	if (ifDue && !(await isLocalConsolidationDue(root))) {
		return { skipped: "not_due" };
	}

	writeAttemptTime(root);
	const claimed = await claimPending(root, { holder: "local", limit });
	if (claimed.leased) {
		return { skipped: "leased", holder: claimed.holder, expiresAt: claimed.expiresAt };
	}
	if (!claimed.batchId || !claimed.events?.length) {
		return { skipped: "empty" };
	}

	const { batchId, events } = claimed;
	const runComplete = complete ?? createCompletion(paths);
	const config = modelSettings(paths, { thinking: "low", ...settings });
	const core = readTwinCore(root);

	let lastError = null;
	for (let attempt = 0; attempt < 2; attempt++) {
		const inputObj = {
			batchId,
			events,
			core,
			schema: TWIN_APPLY_SCHEMA_TEXT,
			...(lastError ? { previousValidationError: lastError, instruction: "请修正上一轮输出的校验错误，只返回修正后的完整 JSON 对象。" } : {}),
		};
		let payload;
		try {
			const reply = await runComplete({
				systemPrompt: TWIN_CONSOLIDATION_GUIDE,
				input: JSON.stringify(inputObj),
			}, config);
			payload = extractJsonObject(reply.text);
			payload.batchId = batchId;
			return await applyTwinEdits(root, payload, { holder: "local" });
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			if (attempt === 1) {
				await releaseLease(root, batchId).catch(() => {});
				throw error;
			}
		}
	}
}

export async function maybeScheduleLocalConsolidation(paths) {
	if (process.env.RESEARCH_PI_DISABLE_AUTO_TWIN === "1" || process.env.NODE_TEST_CONTEXT) {
		return { scheduled: false };
	}
	try {
		const root = companionRoot(paths);
		const due = await isLocalConsolidationDue(root);
		if (!due) return { scheduled: false };
		const child = spawn(process.execPath, [PI_BIN, "companion", "consolidate", "--if-due"], {
			detached: true,
			stdio: "ignore",
			env: process.env,
		});
		child.on("error", () => {});
		child.unref();
		return { scheduled: true };
	} catch {
		return { scheduled: false };
	}
}
