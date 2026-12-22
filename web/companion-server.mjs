import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { discoverPortfolioWorkspaces, readPortfolioPulse } from "../.pi/lib/companion-portfolio.mjs";
import {
	applyTwinEdits,
	captureTwinEvent,
	ensureTwinFiles,
	listTwinChanges,
	loadJSON,
	readPendingEvents,
	readTwinCore,
	revertTwinChange,
	saveJSON,
} from "../.pi/lib/companion-twin.mjs";
import { redactConversationText } from "../.pi/lib/sensitive-text.mjs";
import { dotsGuide } from "./dots-plugin.mjs";

const ALLOWED_DOC_RE = /^(PROFILE\.md|THREADS\.md|CHANGELOG\.md|CASEBOOK\/[a-z0-9][a-z0-9-]{0,63}\.md)$/;
const EDITABLE_DOC_RE = /^(PROFILE\.md|THREADS\.md|CASEBOOK\/[a-z0-9][a-z0-9-]{0,63}\.md)$/;

export function createCompanionApi({ install, stateRoot, runProcess = execFile }) {
	const root = join(stateRoot, "memory", "companion");
	const agentDir = join(stateRoot, "agent");
	const paths = { stateRoot, memoryDir: join(stateRoot, "memory"), agentDir, harnessRoot: install };
	const workspacesFile = join(root, "workspaces.json");
	const readWorkspaces = () => loadJSON(workspacesFile, []);
	const env = {
		...process.env,
		RESEARCH_PI_STATE_DIR: stateRoot,
		RESEARCH_PI_DEV_MODE: stateRoot === join(install, ".pi") ? "1" : "0",
	};

	let job = null;

	function cli(args, body, current) {
		return new Promise((resolve, reject) => {
			const task = runProcess(
				process.execPath,
				[join(install, "bin", "pi.mjs"), "companion", ...args],
				{ cwd: install, env, maxBuffer: 4 * 1024 * 1024 },
				(error, stdout, stderr) => {
					if (error) reject(new Error(redactConversationText(stderr.trim() || "Companion process stopped.")));
					else resolve(stdout);
				},
			);
			if (current) {
				Object.defineProperty(current, "child", {
					value: task,
					writable: true,
					configurable: true,
					enumerable: false,
				});
			}
			task.stdin?.on("error", () => {});
			task.stdin?.end(body);
		});
	}

	function startJob(kind, work) {
		if (job?.busy) throw new Error("Another companion job is already running.");
		const current = { id: randomUUID(), kind, started: new Date().toISOString(), busy: true };
		job = current;
		work(current)
			.then(result => { current.result = result; })
			.catch(error => { current.error = error instanceof Error ? error.message : String(error); })
			.finally(() => {
				current.busy = false;
				current.finished = new Date().toISOString();
				current.child = undefined;
			});
		return { job: current };
	}

	return async function companion(input = {}) {
		const { action, id } = input;
		switch (action) {
			case "overview": {
				ensureTwinFiles(root);
				const [core, pendingInfo] = await Promise.all([
					Promise.resolve(readTwinCore(root)),
					readPendingEvents(root, { limit: 25 }),
				]);
				return {
					core,
					pendingEvents: pendingInfo.events,
					changes: listTwinChanges(root, { limit: 20 }),
					workspaces: discoverPortfolioWorkspaces(paths),
					dots: dotsGuide(install, stateRoot),
					job,
				};
			}

			case "pulse":
				return await readPortfolioPulse(paths);

			case "doc": {
				ensureTwinFiles(root);
				const docPath = String(input.path ?? "").trim();
				if (!ALLOWED_DOC_RE.test(docPath)) {
					throw new Error("Invalid document path.");
				}
				const abs = join(root, docPath);
				const exists = existsSync(abs);
				return {
					path: docPath,
					exists,
					content: exists ? readFileSync(abs, "utf8") : "",
				};
			}

			case "saveDoc": {
				ensureTwinFiles(root);
				const docPath = String(input.path ?? "").trim();
				if (!EDITABLE_DOC_RE.test(docPath)) {
					throw new Error("This document cannot be edited directly.");
				}
				const content = typeof input.content === "string" ? input.content : "";
				const reason = String(input.reason ?? "").trim() || `Edited ${docPath} in Companion`;
				return await applyTwinEdits(
					root,
					{ reason, edits: [{ path: docPath, action: "write", content }] },
					{ holder: "web" },
				);
			}

			case "capture": {
				ensureTwinFiles(root);
				const text = String(input.text ?? "").trim();
				if (!text) throw new Error("Enter a note before capturing.");
				const kind = typeof input.kind === "string" && input.kind.trim() ? input.kind.trim() : "note";
				return captureTwinEvent(root, { kind, proposer: "user", source: "web", text });
			}

			case "consolidate": {
				ensureTwinFiles(root);
				const args = ["consolidate"];
				if (typeof input.model === "string" && /^[^/\s]+\/\S+$/.test(input.model.trim())) {
					args.push("--model", input.model.trim());
				} else if (typeof input.preferredModel === "string" && /^[^/\s]+\/\S+$/.test(input.preferredModel.trim())) {
					args.push("--preferred-model", input.preferredModel.trim());
				}
				return startJob("consolidate", async current => {
					const stdout = await cli(args, undefined, current);
					try {
						return JSON.parse(stdout.trim());
					} catch {
						return { raw: stdout.trim() };
					}
				});
			}

			case "job":
				return { job };

			case "cancel":
				if (!job?.busy || (id && id !== job.id) || !job.child) {
					throw new Error("That job is no longer running.");
				}
				job.cancelled = true;
				job.child.kill("SIGTERM");
				return { job };

			case "revert": {
				const changeId = String(input.changeId ?? id ?? "").trim();
				if (!changeId) throw new Error("Specify a changeId to revert.");
				return await revertTwinChange(root, changeId);
			}

			case "add":
			case "remove": {
				const target = String(input.path ?? "").trim();
				if (!isAbsolute(target)) throw new Error("Use an absolute directory path.");
				mkdirSync(root, { recursive: true, mode: 0o700 });
				const selected = new Set(readWorkspaces());
				if (action === "remove") {
					selected.delete(existsSync(target) ? realpathSync(target) : target);
				} else {
					if (!existsSync(target) || !statSync(target).isDirectory()) {
						throw new Error("Expected an existing directory path.");
					}
					const real = realpathSync(target);
					if (existsSync(join(real, ".companion-root"))) {
						throw new Error("The Companion memory directory cannot be registered as a project.");
					}
					selected.add(real);
				}
				const next = [...selected];
				saveJSON(workspacesFile, next);
				return { workspaces: next, portfolio: discoverPortfolioWorkspaces(paths) };
			}

			case "syncWorkspaces": {
				mkdirSync(root, { recursive: true, mode: 0o700 });
				const disc = discoverPortfolioWorkspaces(paths);
				const selected = new Set(disc.registered);
				const added = [];
				for (const candidate of disc.discovered) {
					if (!selected.has(candidate)) {
						selected.add(candidate);
						added.push(candidate);
					}
				}
				const next = [...selected];
				saveJSON(workspacesFile, next);
				return { workspaces: next, added, portfolio: discoverPortfolioWorkspaces(paths) };
			}

			default:
				throw new Error("Unknown companion action.");
		}
	};
}
