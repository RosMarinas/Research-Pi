import { windowsPowerShell, POWERSHELL_PREAMBLE } from "./windows-native.mjs";
import { inspectCapabilityAuthorization, normalizeSshTarget, resolveCapabilityContext, runBoundedProcess } from "./host-capabilities.mjs";
import { researchPiFullAccessEnabled } from "./project-boundary.mjs";
import { redactConversationText } from "./sensitive-text.mjs";

export function commandWatchFields(spec) {
	if (!spec.cwd) throw Error("Command watches require a workspace");
	if (!spec.intervalMs) throw Error("Choose intervalMs for the command watch");
	if (spec.maxRuns != null && (!Number.isSafeInteger(spec.maxRuns) || spec.maxRuns < 1))
		throw Error("maxRuns must be a positive integer");
	if (spec.sshTarget != null) normalizeSshTarget(spec.sshTarget);
	const command = spec.command;
	if (Array.isArray(command)) {
		if (spec.sshTarget || !command.length || command.length > 128 ||
			command.some(arg => typeof arg !== "string" || arg.includes("\0") || arg.length > 4096) || !command[0].trim())
			throw Error("Use a non-empty local argv array or a command string for SSH");
	} else if (typeof command !== "string" || !command.trim() || command.length > 32768 || command.includes("\0")) {
		throw Error("A command watch needs a non-empty command");
	}
	return {
		command: Array.isArray(command) ? [...command] : command.trim(),
		sshTarget: spec.sshTarget?.trim(), grantId: spec.grantId,
		commandFullAccess: spec.commandFullAccess === true,
		maxRuns: spec.maxRuns, runs: spec.runs ?? 0,
	};
}

// A recurring check cannot consume one-time access or inherit a more privileged
// resident Host. Resolve the original authority again on every invocation.
export async function authorizeCommand(watch, { env, stateRoot }) {
	if (watch.commandFullAccess && watch.ownerFullAccess !== false && !watch.grantId && researchPiFullAccessEnabled(env)) return;
	if (!watch.sshTarget && !Array.isArray(watch.command))
		throw Error("Local shell commands require full access. Use approved local argv or a timer.");
	const context = await resolveCapabilityContext(watch.cwd, watch.capabilitySessionId, { stateRoot });
	const input = watch.sshTarget
		? { kind: "ssh-target", target: watch.sshTarget, grantId: watch.grantId }
		: { kind: "host-command", argv: watch.command, cwd: watch.cwd, grantId: watch.grantId };
	const { grant } = await inspectCapabilityAuthorization(context, input);
	if (!["session", "project"].includes(grant?.scope))
		throw Error("Command watches need an approved session or project " + input.kind + " grant");
	return grant.id;
}

export async function probeCommand(watch, options) {
	await authorizeCommand(watch, options);
	const { env, signal } = options;
	let argv;
	if (watch.sshTarget) {
		const { destination, port } = normalizeSshTarget(watch.sshTarget);
		argv = [env.PI_RESEARCH_SSH_BIN || "ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
			"-o", "ConnectTimeout=10", ...(port ? ["-p", String(port)] : []), destination, watch.command];
	} else if (Array.isArray(watch.command)) {
		argv = watch.command;
	} else if (process.platform === "win32") {
		const shell = await windowsPowerShell();
		argv = [shell.exe, ...shell.args, POWERSHELL_PREAMBLE + watch.command];
	} else {
		argv = ["/bin/sh", "-c", watch.command];
	}
	const result = await runBoundedProcess(argv[0], argv.slice(1), { cwd: watch.cwd, env, signal, probe: true, timeoutSeconds: 15 });
	if (result.aborted) throw Error("Command probe interrupted");
	if (result.timedOut) throw Error("Command probe timed out after 15s");
	if (result.exitCode !== 0) throw Error("Command probe exited with " + (result.signal || result.exitCode));
	if (result.outputTruncated) throw Error("Command probe output too large");
	const line = result.stdout.trim().split("\n").at(-1);
	let data;
	try { data = line.startsWith("{") ? JSON.parse(line) : { status: line }; } catch {}
	if (!["running", "completed", "failed", "changed"].includes(data?.status))
		throw Error("Expected running, completed, failed or changed on the last stdout line (plain or JSON status)");
	const summary = typeof data.summary === "string" ? redactConversationText(data.summary.trim()).slice(0, 1000) : "";
	return { status: data.status, summary: summary || data.status };
}
