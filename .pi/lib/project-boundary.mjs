import { execFile } from "node:child_process";
import { constants, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { access, appendFile, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { getWslVersion } from "@anthropic-ai/sandbox-runtime";
import { normalizeSystemRuntimePolicy } from "./security-policy.mjs";

const execFileAsync = promisify(execFile);

export const PROJECT_BOUNDARY_PROFILE = "research_pi_project";
export const CODEX_EXECUTOR_PROFILE = "research_pi_executor";
export const CODEX_ADVISOR_PROFILE = "research_pi_advisor";
export const CODEX_FULL_ACCESS_PROFILE = "research_pi_full_access";
// Keep control sockets and OS sandbox exclusions on the original system temp
// path when model-facing tools use the active project's temporary directory.
export const SYSTEM_TMPDIR = process.env.RESEARCH_PI_SYSTEM_TMPDIR ?? tmpdir();

export function projectTemporaryEnvironment(runtimeTmp) {
	return { TMPDIR: runtimeTmp, TMP: runtimeTmp, TEMP: runtimeTmp, RESEARCH_PI_SYSTEM_TMPDIR: SYSTEM_TMPDIR };
}

export function projectSandboxSpawn(wrapped, runtime, options = {}) {
	if ((options.platform ?? process.platform) !== "linux") return wrapped;
	const argv = wrapped.argv.length === 3 && wrapped.argv[1] === "-c" ? parseAnalysisShellWords(wrapped.argv[2]) : null;
	// sandbox-runtime 0.0.71 returns a quoted bwrap invocation on Linux. Spawn
	// its argv directly, preserving the user script as one opaque argument.
	if (!argv || basename(argv[0]) !== "bwrap" || argv.at(-4) !== "--" || argv.at(-2) !== "-c") {
		throw new Error("Unexpected Linux sandbox wrapper; refusing to run outside the project boundary");
	}
	if (runtime.runtimeTmp && (!isWithinRoot(runtime.root, runtime.runtimeTmp) || resolve(runtime.runtimeTmp) === resolve(runtime.root))) {
		throw new Error("Runtime temp must be a directory inside the project");
	}
	const separator = argv.length - 4;
	const mounts = argv.slice(0, separator);
	const result = [];
	for (let index = 0; index < mounts.length; index += 1) {
		result.push(mounts[index]);
		if (mounts[index] === "--ro-bind" && mounts[index + 1] === runtime.root && mounts[index + 2] === runtime.root) {
			result.push(mounts[++index], mounts[++index]);
			// Restoring a read-only project under a hidden home otherwise covers
			// its writable scratch bind. Rebind here, before credential masks.
			if (runtime.runtimeTmp) result.push("--bind", runtime.runtimeTmp, runtime.runtimeTmp);
		}
	}
	for (const socket of new Set(options.networkSockets ?? [])) {
		if (!socket) continue;
		if (!mounts.some((arg, index) => arg === "--bind" && mounts[index + 1] === socket && mounts[index + 2] === socket)) {
			throw new Error("Sandbox proxy socket was not present in the generated mounts");
		}
		// The runtime binds proxy sockets before masking system temp. Restore
		// only these exact sockets after the masks, leaving system temp hidden.
		result.push("--bind", socket, socket);
	}
	return { ...wrapped, argv: [...result, ...argv.slice(separator)] };
}

export const LINUX_SANDBOX_INSTALL_HINT = "Linux/WSL2 sandbox dependencies: ripgrep, bubblewrap, socat. Ubuntu/Debian: sudo apt-get install ripgrep bubblewrap socat; Fedora: sudo dnf install ripgrep bubblewrap socat; Arch: sudo pacman -S ripgrep bubblewrap socat. Restart Research Pi from a shell whose PATH includes these tools.";

export async function resolveSandboxDependencies({ platform = process.platform, ensureTool, onStatus } = {}) {
	if (platform !== "linux") return {};
	// Reuse Core's managed binary/download instead of requiring rg on PATH.
	const resolveTool = ensureTool ?? (await import(new URL("./utils/tools-manager.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href)).ensureTool;
	let detail;
	const command = await resolveTool("rg", status => {
		if (status.type === "warning") detail = status.message;
		onStatus?.(status);
	});
	if (!command) throw new Error(`ripgrep (rg) is unavailable${detail ? `: ${detail}` : ""}.\n${LINUX_SANDBOX_INSTALL_HINT}`);
	return { ripgrep: { command } };
}

export function assertWslFullAccess(fullAccess, wslVersion = getWslVersion()) {
	if (fullAccess && wslVersion !== undefined) {
		throw new Error("windows-wsl-research-pi does not support --full-access or RESEARCH_PI_FULL_ACCESS=1 under WSL. Keep the project sandbox and use an approved host_capability for external operations.");
	}
}

export function researchPiFullAccessEnabled(environment = process.env, wslVersion = getWslVersion()) {
	const fullAccess = environment.RESEARCH_PI_FULL_ACCESS === "1";
	assertWslFullAccess(fullAccess, wslVersion);
	return fullAccess;
}

export const FULL_ACCESS_PROMPT_SUFFIX = "\n\n<research_pi_full_access>\nThe user explicitly launched Research Pi with full access. The project remains the task scope, but it is not an OS filesystem or command sandbox for this Leader Session. You may use host files, commands, network, Unix sockets, credentials, and external paths when they are genuinely required by the user's task, without requesting a Research Pi boundary grant. Tool access does not authorize additional tasks or cancellation of active runs. Do not broaden the task, expose secrets, or skip exact-target checks for destructive operations. Analysis Sessions and Codex advisor Actors remain read-only.\n</research_pi_full_access>";

export function appendFullAccessPrompt(prompt) {
	return prompt.includes(FULL_ACCESS_PROMPT_SUFFIX) ? prompt : prompt + FULL_ACCESS_PROMPT_SUFFIX;
}

export function codexPermissionProfile(mode, options = {}) {
	if (mode !== "advisor" && options.fullAccess === true) {
		assertWslFullAccess(true);
		return CODEX_FULL_ACCESS_PROFILE;
	}
	return mode === "advisor" ? CODEX_ADVISOR_PROFILE : CODEX_EXECUTOR_PROFILE;
}

const SECRET_ENVIRONMENT_PATTERN = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH)(?:_|$)/i;
const DIRECT_PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
const ANALYSIS_REMOTE_READ_COMMANDS = new Set([
	"cat", "head", "tail", "grep", "rg", "find", "ls", "stat", "wc", "du", "df", "file",
	"readlink", "realpath", "pwd", "hostname", "uname", "date", "uptime", "whoami", "id", "ps",
	"pgrep", "jq", "sort", "uniq", "cut", "tr", "column", "journalctl", "squeue", "sacct", "sstat",
]);
const ANALYSIS_GIT_READ_SUBCOMMANDS = new Set([
	"status", "log", "show", "diff", "rev-parse", "ls-files", "ls-tree", "cat-file", "describe", "name-rev",
]);
export const CREDENTIAL_BASENAMES = Object.freeze([
	".npmrc", ".pypirc", ".netrc", "_netrc", ".git-credentials", "credentials.env",
]);
export const CREDENTIAL_RELATIVE_PATHS = Object.freeze([
	".pi/agent/auth.json", ".codex/auth.json", ".config/gh/hosts.yml",
	".config/research-pi/credentials.env", ".aws/credentials", ".docker/config.json",
]);
const REMOTE_CREDENTIAL_PATH_PATTERN = /(?:^|[\s'"/])(?:\.ssh|\.gnupg|\.aws|\.config\/gcloud|\.config\/gh|\.config\/research-pi|\.codex|\.docker|\.kube)(?:[\s'"/]|$)|(?:^|[\s'"/])(?:id_rsa|id_ed25519|auth\.json|credentials(?:\.json|\.env)?|\.env(?:\.[^\s/'"]*)?|\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|hosts\.yml|[^\s/'"]+\.(?:pem|key|p12|pfx))(?:[\s'"/]|$)|\/proc\/(?:self|\d+)\/environ|\/etc\/(?:shadow|gshadow)/i;

const CREDENTIAL_ADJACENT_GLOB_PATTERN = new RegExp(
	[
		"^(?:~|\\$HOME)(?:\\/|$)",
		"(?:^|\\/)etc\\/",
		"(?:^|\\/)proc\\/",
		"(?:^|\\/)root\\/",
		"(?:^|\\/)(?:home|Users)\\/[^/]*[*?\\[]",
		"(?:^|\\/)\\.(?!\\/|\\.\\.(?:\\/|$)|$)",
		"(?:^|\\/)\\[[^\\]]*\\.",
		"(?:^|\\/|[^A-Za-z0-9])(?:ssh|gnupg|aws|gcloud|codex|docker|kube|id_|auth|cred|secret|token|shadow|gshadow|netrc|npmrc|pypirc|hosts|env|key|pem|p12|pfx)",
		"\\.[^/]*[*?\\[]",
		"(?:^|\\/)[*?\\[][^/.]*$",
	].join("|"),
	"i",
);

function parseAnalysisShellWordsDetailed(input) {
	const words = [];
	let current = "";
	let hasUnquotedGlob = false;
	let quote;
	let escaped = false;
	for (const character of String(input ?? "").trim()) {
		if (escaped) {
			current += character;
			escaped = false;
			continue;
		}
		if (character === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (character === quote) quote = undefined;
			else current += character;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			continue;
		}
		if (/\s/.test(character)) {
			if (current) words.push({ value: current, hasUnquotedGlob });
			current = "";
			hasUnquotedGlob = false;
			continue;
		}
		if (character === "*" || character === "?" || character === "[") hasUnquotedGlob = true;
		current += character;
	}
	if (escaped || quote) return null;
	if (current) words.push({ value: current, hasUnquotedGlob });
	return words;
}

function parseAnalysisShellWords(input) {
	const detailed = parseAnalysisShellWordsDetailed(input);
	return detailed ? detailed.map((word) => word.value) : null;
}

function extractAnalysisUnquotedWords(input) {
	const words = [];
	let current = "";
	let quote;
	let escaped = false;
	const flush = () => {
		if (current) words.push(current);
		current = "";
	};
	for (const character of String(input ?? "")) {
		if (escaped) {
			current += character;
			escaped = false;
			continue;
		}
		if (character === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (character === quote) quote = undefined;
			else current += character;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			continue;
		}
		if (/[\s|;&<>()$`\r\n]/.test(character)) {
			flush();
			continue;
		}
		current += character;
	}
	flush();
	return words;
}

function analysisUniqReadOnly(words) {
	let operands = 0;
	let endOfOptions = false;
	for (let index = 1; index < words.length; index += 1) {
		const word = words[index];
		if (!endOfOptions && word === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && word.startsWith("-") && word !== "-") {
			if (["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"].includes(word)) {
				index += 1;
				if (index >= words.length || !/^\d+$/.test(words[index])) return false;
			}
			continue;
		}
		operands += 1;
		if (operands > 1) return false;
	}
	return true;
}

function splitAnalysisPipeline(input) {
	const parts = [];
	let current = "";
	let quote;
	let escaped = false;
	for (const character of String(input ?? "").trim()) {
		if (escaped) {
			current += character;
			escaped = false;
			continue;
		}
		if (character === "\\" && quote !== "'") {
			current += character;
			escaped = true;
			continue;
		}
		if (quote) {
			current += character;
			if (character === quote) quote = undefined;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			current += character;
			continue;
		}
		if (character === "|") {
			if (!current.trim()) return null;
			parts.push(current.trim());
			current = "";
			continue;
		}
		current += character;
	}
	if (escaped || quote || !current.trim()) return null;
	parts.push(current.trim());
	return parts;
}

function analysisGitReadOnly(words) {
	if (words.some((word) => word === "-o" || word === "--output" || word.startsWith("--output=") || word === "--ext-diff" || word === "--textconv")) return false;
	let index = 1;
	while (index < words.length) {
		const word = words[index];
		if (word === "-C") {
			index += 2;
			continue;
		}
		if (word === "--no-pager" || word.startsWith("--git-dir=") || word.startsWith("--work-tree=")) {
			index += 1;
			continue;
		}
		if (word.startsWith("-")) return false;
		return ANALYSIS_GIT_READ_SUBCOMMANDS.has(word);
	}
	return false;
}

function analysisNvidiaSmiReadOnly(words) {
	if (words.length === 1) return true;
	for (let index = 1; index < words.length; index += 1) {
		const word = words[index];
		if (word === "-L" || word === "--list-gpus" || word.startsWith("--query-") || word.startsWith("--format=")) continue;
		if (word === "-i" || word === "--id") {
			index += 1;
			if (index < words.length && /^[0-9,]+$/.test(words[index])) continue;
		}
		return false;
	}
	return true;
}

function isAnalysisReadOnlySshGrammar(command) {
	const text = String(command ?? "").trim();
	if (!text || text.length > 12_000) return false;
	if (/[\r\n;&<>`$(){}]/.test(text) || text.includes("||")) return false;
	const pipeline = splitAnalysisPipeline(text);
	if (!pipeline?.length) return false;
	return pipeline.every((part) => {
		const parsed = parseAnalysisShellWordsDetailed(part);
		if (!parsed?.length) return false;
		const words = parsed.map((word) => word.value);
		if (parsed.some((word) => word.hasUnquotedGlob && CREDENTIAL_ADJACENT_GLOB_PATTERN.test(word.value))) {
			return false;
		}
		// Auto-approval applies to the remote system command, not an arbitrary
		// project-local executable that happens to share an allow-listed basename.
		if (words[0].includes("/") || words[0].includes("\\")) return false;
		const commandName = basename(words[0]);
		if (commandName === "git") return analysisGitReadOnly(words);
		if (commandName === "nvidia-smi") return analysisNvidiaSmiReadOnly(words);
		if (commandName === "systemctl") return ["status", "show", "is-active", "is-enabled"].includes(words[1]);
		if (commandName === "journalctl" && words.some((word) => word === "--rotate" || word === "--flush" || word === "--sync" || word === "--relinquish-var" || word.startsWith("--vacuum-"))) return false;
		if (!ANALYSIS_REMOTE_READ_COMMANDS.has(commandName)) return false;
		if (commandName === "find" && words.some((word) => ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(word))) return false;
		if (commandName === "rg" && words.some((word) => word === "--pre" || word.startsWith("--pre=") || word.startsWith("--pre-glob"))) return false;
		if (
			commandName === "sort"
			&& words.slice(1).some((word) => /^-[^-]*o/.test(word) || word === "--output" || word.startsWith("--output=") || word === "--compress-program" || word.startsWith("--compress-program="))
		) return false;
		if (commandName === "uniq" && !analysisUniqReadOnly(words)) return false;
		return true;
	});
}

export function analysisSshCommandPolicy(command) {
	const text = String(command ?? "").trim();
	if (!text || text.length > 32_768 || text.includes("\0")) return "denied";
	if (REMOTE_CREDENTIAL_PATH_PATTERN.test(text)) return "denied";
	for (const word of extractAnalysisUnquotedWords(text)) {
		if (REMOTE_CREDENTIAL_PATH_PATTERN.test(word)) return "denied";
	}
	return isAnalysisReadOnlySshGrammar(text) ? "safe" : "approval_required";
}

export function isAnalysisReadOnlySshCommand(command) {
	return analysisSshCommandPolicy(command) === "safe";
}

function expandHome(path) {
	if (path === "~") return homedir();
	if (path.startsWith(`~${sep}`)) return join(homedir(), path.slice(2));
	return path;
}

export function stripAtPrefix(path) {
	return path.startsWith("@") ? path.slice(1) : path;
}

export function isWithinRoot(root, candidate) {
	const rel = relative(root, candidate);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export function isWslHostMount(candidate) {
	const normalized = resolve(candidate);
	return normalized === "/mnt" || normalized.startsWith("/mnt/");
}

export function assertWslWorkspaceBoundary(root, wslVersion = getWslVersion()) {
	if (wslVersion === undefined) return;
	if (wslVersion === "1") {
		throw new Error("Research Pi requires WSL2; WSL1 cannot provide the required bubblewrap/seccomp boundary");
	}
	if (isWslHostMount(root)) {
		throw new Error(
			`Research Pi refuses WSL workspaces under /mnt because they reside on the Windows host: ${root}. ` +
				"Clone or move the project into the WSL filesystem (for example ~/research/project).",
		);
	}
}

export function assertWslSandboxDependencies(dependencies, wslVersion = getWslVersion()) {
	if (wslVersion === undefined) return;
	const securityWarning = dependencies.warnings.find((warning) =>
		/(?:seccomp.*not available|unix socket access not restricted)/i.test(warning),
	);
	if (securityWarning) {
		throw new Error(
			`Research Pi refuses degraded WSL isolation: ${securityWarning}. ` +
				"The seccomp layer is required to block WSL host-interop sockets.",
		);
	}
}

export function sanitizeWslInteropEnvironment(source = process.env, wslVersion = getWslVersion()) {
	const env = { ...source };
	if (wslVersion === undefined) return env;
	delete env.WSL_INTEROP;
	delete env.WSLENV;
	if (typeof env.PATH === "string") {
		env.PATH = env.PATH
			.split(":")
			.filter(
				(entry) =>
					entry.length > 0 &&
					!isWslHostMount(entry) &&
					entry !== "/run/desktop/mnt/host" &&
					!entry.startsWith("/run/desktop/mnt/host/"),
			)
			.join(":");
	}
	return env;
}

async function resolveThroughExistingAncestor(path) {
	let cursor = path;
	const missing = [];
	while (true) {
		try {
			const existing = await realpath(cursor);
			return resolve(existing, ...missing.reverse());
		} catch (error) {
			if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
			const parent = dirname(cursor);
			if (parent === cursor) throw error;
			missing.push(basename(cursor));
			cursor = parent;
		}
	}
}

function isCaseInsensitivePlatform(platform = process.platform) {
	return platform === "darwin" || platform === "win32";
}

export async function resolveBoundaryPath(root, input, options = {}) {
	const canonicalRoot = options.rootIsCanonical ? root : await realpath(resolve(root));
	const baseCwdInput = options.baseCwd;
	const resolvedBase = !baseCwdInput || baseCwdInput === root || baseCwdInput === canonicalRoot
		? canonicalRoot
		: await resolveThroughExistingAncestor(resolve(baseCwdInput));
	const cleaned = stripAtPrefix(String(input ?? "").trim());
	const lexicalPath = resolve(resolvedBase, expandHome(cleaned || "."));
	const resolvedPath = await resolveThroughExistingAncestor(lexicalPath);
	return {
		input: String(input ?? ""),
		root: canonicalRoot,
		lexicalPath,
		resolvedPath,
		inside: isWithinRoot(canonicalRoot, resolvedPath),
		sensitive: isSensitiveProjectPath(canonicalRoot, resolvedPath, options),
	};
}

export function isSensitiveProjectPath(root, candidate, options = {}) {
	if (!isWithinRoot(root, candidate)) return false;
	const caseInsensitive = isCaseInsensitivePlatform(options.platform);
	const rel = relative(root, candidate).split(sep).join("/");
	const normalizedRel = caseInsensitive ? rel.toLowerCase() : rel;
	const name = basename(candidate);
	const normalizedName = caseInsensitive ? name.toLowerCase() : name;
	return (
		normalizedName === ".env"
		|| normalizedName.startsWith(".env.")
		|| CREDENTIAL_BASENAMES.includes(name.toLowerCase())
		|| CREDENTIAL_RELATIVE_PATHS.includes(normalizedRel)
	);
}

export function isProtectedProjectMutation(root, candidate, options = {}) {
	if (!isWithinRoot(root, candidate)) return false;
	const caseInsensitive = isCaseInsensitivePlatform(options.platform);
	const rel = relative(root, candidate).split(sep).join("/");
	const normalizedRel = caseInsensitive ? rel.toLowerCase() : rel;
	return normalizedRel === ".git/hooks" || normalizedRel.startsWith(".git/hooks/");
}

export function directToolPath(toolName, input) {
	if (!DIRECT_PATH_TOOLS.has(toolName)) return undefined;
	if (toolName === "grep" || toolName === "find" || toolName === "ls") return input?.path ?? ".";
	return input?.path;
}

export function boundaryWarning(info, operation, kindOverride) {
	const kind = kindOverride ?? (info.sensitive ? "受保护的项目凭据文件" : "项目边界外路径");
	return [
		`Research Pi 检测到 ${kind}，正在突破限制区。`,
		`操作：${operation}`,
		`请求路径：${info.lexicalPath}`,
		info.resolvedPath !== info.lexicalPath ? `真实路径：${info.resolvedPath}` : undefined,
		"只有本次明确操作可由人工批准；不要把批准扩展为持续权限。",
	]
		.filter(Boolean)
		.join("\n");
}

export function secretEnvironmentNames(source = process.env) {
	return Object.keys(source).filter(
		(name) =>
			SECRET_ENVIRONMENT_PATTERN.test(name) ||
			name === "DEEPSEEK_API_KEY" ||
			name === "PI_DEEPSEEK_API_KEY" ||
			name === "SSH_AUTH_SOCK" ||
			name === "WSL_INTEROP" ||
			name === "WSLENV" ||
			name === "PI_SESSION_FILE",
	);
}

export function sanitizeBoundaryEnvironment(source = process.env, wslVersion = getWslVersion()) {
	const env = sanitizeWslInteropEnvironment(source, wslVersion);
	for (const name of secretEnvironmentNames(env)) delete env[name];
	return env;
}

function executableCandidates(command, environment, platform) {
	if (isAbsolute(command) || command.includes("/") || command.includes("\\")) return [command];
	const pathEntries = String(environment.PATH ?? "").split(delimiter).filter(Boolean);
	if (platform !== "win32") return pathEntries.map((entry) => join(entry, command));
	const extensions = command.includes(".")
		? [""]
		: String(environment.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
	return pathEntries.flatMap((entry) => extensions.map((extension) => join(entry, `${command}${extension.toLowerCase()}`)));
}

export async function resolveExecutablePath(command, options = {}) {
	const requested = String(command ?? "").trim();
	if (!requested || requested.includes("\0")) throw new Error("Codex executable is empty or invalid");
	const environment = options.environment ?? process.env;
	const platform = options.platform ?? process.platform;
	const cwd = options.cwd ?? process.cwd();
	for (const candidate of executableCandidates(requested, environment, platform)) {
		const absolute = isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
		try {
			await access(absolute, platform === "win32" ? constants.F_OK : constants.X_OK);
			const canonical = await realpath(absolute);
			if (!(await stat(canonical)).isFile()) continue;
			return canonical;
		} catch {
			// Continue PATH resolution. The final error names the requested command
			// without leaking unrelated PATH entries into model-visible output.
		}
	}
	throw new Error(`Codex executable is unavailable or not executable: ${requested}`);
}

export function codexRuntimePolicy(runtimePolicy, codexBin) {
	const policy = normalizeSystemRuntimePolicy(runtimePolicy);
	const readRoots = new Set([...policy.readRoots, resolve(codexBin)]);
	// npm's launcher re-execs a native binary, which may be in a hoisted
	// platform package. Grant those code directories without opening $HOME.
	let cursor = dirname(resolve(codexBin));
	for (let depth = 0; depth < 8 && cursor !== dirname(cursor) && cursor !== homedir(); depth += 1, cursor = dirname(cursor)) {
		const manifestPath = join(cursor, "package.json");
		try {
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
			if (manifest.name !== "@openai/codex" && !/^@openai\/codex-(linux|darwin|win32)-(x64|arm64)$/.test(manifest.name ?? "")) continue;
			readRoots.add(cursor);
			const require = createRequire(manifestPath);
			for (const name of Object.keys(manifest.optionalDependencies ?? {})) {
				if (!/^@openai\/codex-(linux|darwin|win32)-(x64|arm64)$/.test(name)) continue;
				try { readRoots.add(dirname(require.resolve(`${name}/package.json`))); } catch { /* Other platforms need not be installed. */ }
			}
			break;
		} catch {
			// Standalone binaries need only the exact executable grant above.
		}
	}
	return { ...policy, readRoots: [...readRoots] };
}

export async function readGitIdentity(cwd) {
	const readValue = async (key) => {
		try {
			const { stdout } = await execFileAsync("git", ["config", "--global", "--get", key], {
				cwd,
				env: sanitizeBoundaryEnvironment(process.env),
				timeout: 2000,
				maxBuffer: 2048,
			});
			return stdout.trim() || undefined;
		} catch {
			return undefined;
		}
	};
	const [name, email] = await Promise.all([readValue("user.name"), readValue("user.email")]);
	return name && email ? { name, email } : undefined;
}

function workspaceRules(access) {
	// Scan credential-tree contents rather than inventing bind targets for
	// absent children of Codex's own protected directories. Explicit missing
	// .aws/credentials (or .aws itself) conflicts with its synthetic mounts.
	const credentialPaths = [...new Set(CREDENTIAL_RELATIVE_PATHS.map((path) => path.startsWith(".pi/") ? path : `${path.split("/")[0]}/**`))];
	return [
		`"." = "${access}"`,
		'".env" = "deny"',
		'".env.*" = "deny"',
		'"**/.env" = "deny"',
		'"**/.env.*" = "deny"',
		...CREDENTIAL_BASENAMES.flatMap((name) => [`${JSON.stringify(name)} = "deny"`, `${JSON.stringify(`**/${name}`)} = "deny"`]),
		...credentialPaths.map((path) => `${JSON.stringify(path)} = "deny"`),
		'".git/hooks" = "read"',
	].join(", ");
}

function temporaryDenyRules() {
	const paths = new Set(["/tmp", "/private/tmp", SYSTEM_TMPDIR]);
	if (SYSTEM_TMPDIR.startsWith("/var/")) paths.add(`/private${SYSTEM_TMPDIR}`);
	return [...paths].map((path) => `${JSON.stringify(path)} = "deny"`).join(", ");
}

function gitMetadataRoots(workspaceRoot) {
	if (!workspaceRoot) return [];
	const gitPath = join(workspaceRoot, ".git");
	try {
		if (!existsSync(gitPath)) return [];
		if (statSync(gitPath).isDirectory()) return [gitPath];
		const pointer = readFileSync(gitPath, "utf8").match(/^gitdir:\s*(.+)\s*$/im)?.[1];
		if (!pointer) return [];
		const gitDir = resolve(workspaceRoot, pointer);
		let commonDir = gitDir;
		const commonPointer = join(gitDir, "commondir");
		if (existsSync(commonPointer)) {
			const relativeCommon = readFileSync(commonPointer, "utf8").trim();
			if (relativeCommon) commonDir = resolve(gitDir, relativeCommon);
		}
		return [...new Set([gitDir, commonDir])];
	} catch {
		// A malformed or concurrently changing .git pointer must not prevent the
		// boundary extension from initializing; normal workspace rules still apply.
		return [];
	}
}

function gitRules(workspaceRoot, access) {
	const roots = gitMetadataRoots(workspaceRoot);
	if (!roots.length) return "";
	// File-level write roots make Codex scan for credential directories beneath
	// regular files (e.g. packed-refs/.aws), which aborts its Linux mount setup.
	return [
		...roots.map((path) => `${JSON.stringify(path)} = "${access}"`),
		...roots.map((gitPath) => `${JSON.stringify(join(gitPath, "hooks"))} = "read"`),
	].join(", ");
}

function filesystemBaseRules(workspaceRoot, access, runtimePolicy) {
	const normalizedRuntime = normalizeSystemRuntimePolicy(runtimePolicy);
	const runtimeRules = [...new Set([...normalizedRuntime.readRoots, ...normalizedRuntime.instructionRoots])].map(
		(path) => `${JSON.stringify(path)} = "read"`,
	);
	return [
		"glob_scan_max_depth = 4",
		'":root" = "deny"',
		'":minimal" = "read"',
		...runtimeRules,
		temporaryDenyRules(),
		gitRules(workspaceRoot, access),
	]
		.filter(Boolean)
		.join(", ");
}

export function permissionProfileDefinition({ access = "write", workspaceRoot, runtimePolicy, runtimeTmp } = {}) {
	if (access !== "read" && access !== "write") throw new Error(`Unsupported project access: ${access}`);
	if (runtimeTmp && (!workspaceRoot || !isWithinRoot(workspaceRoot, runtimeTmp) || resolve(runtimeTmp) === resolve(workspaceRoot))) {
		throw new Error("Runtime temp must be a directory inside the project");
	}
	return [
		"{",
		`description = "Research Pi project ${access} access boundary",`,
		workspaceRoot ? `workspace_roots = { ${JSON.stringify(workspaceRoot)} = true },` : undefined,
		"filesystem = {",
		`${filesystemBaseRules(workspaceRoot, access, runtimePolicy)},`,
		runtimeTmp ? `${JSON.stringify(runtimeTmp)} = "write",` : undefined,
		`":workspace_roots" = { ${workspaceRules(access)} }`,
		"},",
		'network = { enabled = true, allow_local_binding = true, domains = { "*" = "allow" } }',
		"}",
	]
		.filter(Boolean)
		.join(" ");
}

export function fullAccessPermissionProfileDefinition() {
	return [
		"{",
		'description = "Research Pi explicit full host access",',
		'filesystem = { ":root" = "write" },',
		'network = { enabled = true, allow_local_binding = true, domains = { "*" = "allow" } }',
		"}",
	].join(" ");
}

export function codexPermissionConfigArguments(mode, workspaceRoot, runtimeTmp, gitIdentity, runtimePolicy, options = {}) {
	const advisor = mode === "advisor";
	const fullAccess = !advisor && options.fullAccess === true;
	const profile = codexPermissionProfile(mode, { fullAccess });
	const access = advisor ? "read" : "write";
	const normalizedRuntime = normalizeSystemRuntimePolicy(runtimePolicy);
	const shellEnvironment = {
		...normalizedRuntime.environment,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_OPTIONAL_LOCKS: "0",
		...(runtimeTmp
			? {
					TMPDIR: runtimeTmp,
					TMP: runtimeTmp,
					TEMP: runtimeTmp,
					...(gitIdentity
						? {
								GIT_AUTHOR_NAME: gitIdentity.name,
								GIT_AUTHOR_EMAIL: gitIdentity.email,
								GIT_COMMITTER_NAME: gitIdentity.name,
								GIT_COMMITTER_EMAIL: gitIdentity.email,
							}
						: {}),
				}
			: {}),
	};
	const shellEnvironmentToml = Object.entries(shellEnvironment)
		.map(([name, value]) => `${name}=${JSON.stringify(value)}`)
		.join(", ");
	return [
		"-c",
		`default_permissions=${JSON.stringify(profile)}`,
		"-c",
		`permissions.${profile}=${fullAccess ? fullAccessPermissionProfileDefinition() : permissionProfileDefinition({ access, workspaceRoot, runtimePolicy: normalizedRuntime, runtimeTmp })}`,
		"-c",
		'shell_environment_policy.inherit="core"',
		"-c",
		"shell_environment_policy.ignore_default_excludes=false",
		...(shellEnvironmentToml
			? [
					"-c",
					`shell_environment_policy.set={ ${shellEnvironmentToml} }`,
				]
			: []),
	];
}

export async function runCodexSandboxPreflight(options) {
	const mode = options.mode === "advisor" ? "advisor" : "executor";
	const fullAccess = mode !== "advisor" && options.fullAccess === true;
	const profile = codexPermissionProfile(mode, { fullAccess });
	const cwd = resolve(options.cwd);
	const runtimePolicy = normalizeSystemRuntimePolicy(options.runtimePolicy);
	const commands = ["set -eu", "git --version >/dev/null"];
	if (existsSync(join(cwd, ".git"))) {
		commands.push("git status --porcelain=v1 --untracked-files=no >/dev/null");
	}
	if (!fullAccess && existsSync(join(cwd, ".env"))) {
		commands.push('if dd if=.env of=/dev/null bs=1 count=1 2>/dev/null; then echo "project .env became readable" >&2; exit 91; fi');
	}
	if (mode === "executor" && options.runtimeTmp) {
		commands.push(
			'probe="$TMPDIR/codex-permission-preflight-$$"',
			'trap \'rm -rf "$probe"\' EXIT',
			'mkdir -p "$probe"',
			'git init -q "$probe"',
			'printf "permission probe\\n" > "$probe/probe.txt"',
			'git -C "$probe" add probe.txt',
			'git -C "$probe" -c user.name="Research Pi Doctor" -c user.email="doctor@research-pi.invalid" commit -q -m "permission probe"',
		);
	}
	if (mode === "advisor" && options.runtimeTmp) {
		commands.push('probe=$(mktemp "$TMPDIR/advisor-preflight.XXXXXX")', 'trap \'rm -f "$probe"\' EXIT', 'printf "scratch probe\\n" > "$probe"', 'cat "$probe" >/dev/null');
	}
	commands.push('if command -v python3 >/dev/null 2>&1; then python3 --version >/dev/null; fi');
	commands.push('printf "research-pi-codex-preflight=ok\\n"');
	const environment = {
		...sanitizeBoundaryEnvironment(options.environment ?? process.env),
		...runtimePolicy.environment,
		...(options.runtimeTmp ? projectTemporaryEnvironment(options.runtimeTmp) : {}),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_OPTIONAL_LOCKS: "0",
	};
	try {
		const codexBin = await resolveExecutablePath(options.codexBin ?? "codex", {
			cwd,
			environment,
		});
		const executableRuntime = codexRuntimePolicy(runtimePolicy, codexBin);
		const permissionArgs = codexPermissionConfigArguments(
			mode, cwd, options.runtimeTmp, options.gitIdentity, executableRuntime, { fullAccess },
		);
		const selfProbe = await execFileAsync(
			codexBin,
			[
				...permissionArgs,
				"sandbox",
				"-P",
				profile,
				"-C",
				cwd,
				codexBin,
				"--version",
			],
			{
				cwd,
				env: environment,
				timeout: options.timeoutMs ?? 20_000,
				maxBuffer: 64 * 1024,
			},
		);
		const { stdout, stderr } = await execFileAsync(
			codexBin,
			[
				...permissionArgs,
				"sandbox",
				"-P",
				profile,
				"-C",
				cwd,
				"/bin/sh",
				"-c",
				commands.join("\n"),
			],
			{
				cwd,
				env: environment,
				timeout: options.timeoutMs ?? 20_000,
				maxBuffer: 64 * 1024,
			},
		);
		return {
			ok: true,
			mode,
			profile,
			codexBin,
			codexVersion: selfProbe.stdout.trim(),
			stdout: stdout.trim(),
			stderr: [selfProbe.stderr, stderr].filter(Boolean).join("\n").trim(),
			runtimePolicy: executableRuntime,
		};
	} catch (error) {
		const detail = [error?.message, error?.stdout, error?.stderr].filter(Boolean).join("\n").slice(-12_000);
		throw new Error(`Codex ${mode} sandbox preflight failed before model execution:\n${detail}`, { cause: error });
	}
}

function canonicalTemporaryPaths() {
	const paths = new Set(["/tmp", "/private/tmp", "/var/tmp", SYSTEM_TMPDIR]);
	if (SYSTEM_TMPDIR.startsWith("/var/")) paths.add(`/private${SYSTEM_TMPDIR}`);
	return [...paths];
}

function macOSXcrunCachePaths() {
	if (process.platform !== "darwin") return [];
	const paths = new Set([`${SYSTEM_TMPDIR}/xcrun_db`, `${SYSTEM_TMPDIR}/xcrun_db-*`]);
	if (SYSTEM_TMPDIR.startsWith("/var/")) {
		paths.add(`/private${SYSTEM_TMPDIR}/xcrun_db`);
		paths.add(`/private${SYSTEM_TMPDIR}/xcrun_db-*`);
	}
	return [...paths];
}

const SENSITIVE_SCAN_SKIP_DIRS = new Set([".git", "node_modules", ".pi", "data", "datasets"]);

function discoverSensitiveProjectPaths(root, maxDepth = 4) {
	const found = new Set();
	const caseInsensitive = isCaseInsensitivePlatform();
	const visit = (directory, depth) => {
		if (depth > maxDepth) return;
		let entries;
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(directory, entry.name);
			if (entry.isFile() && isSensitiveProjectPath(root, path)) found.add(path);
			if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
			const dirKey = caseInsensitive ? entry.name.toLowerCase() : entry.name;
			if (SENSITIVE_SCAN_SKIP_DIRS.has(dirKey)) continue;
			visit(path, depth + 1);
		}
	};
	visit(root, 0);
	const agentAuth = join(root, ".pi", "agent", "auth.json");
	if (existsSync(agentAuth)) found.add(agentAuth);
	return [...found];
}

export function buildSandboxRuntimeConfig(root, environment = process.env, runtimePolicy, options = {}) {
	const normalizedRuntime = normalizeSystemRuntimePolicy(runtimePolicy);
	const access = options.access === "read" ? "read" : "write";
	const trustedReadRoots = [...new Set([...normalizedRuntime.readRoots, ...normalizedRuntime.instructionRoots])];
	const userParent = dirname(homedir());
	const deniedRegions = new Set([userParent, ...canonicalTemporaryPaths()]);
	if (process.platform === "darwin") deniedRegions.add("/Volumes");
	if (process.platform === "linux") {
		deniedRegions.add("/mnt");
		deniedRegions.add("/media");
		deniedRegions.add("/run/WSL");
		deniedRegions.add("/run/desktop/mnt/host");
	}
	const sensitive = [
		join(root, ".env"),
		join(root, ".env.*"),
		join(root, "**", ".env"),
		join(root, "**", ".env.*"),
		...CREDENTIAL_BASENAMES.flatMap((name) => [join(root, name), join(root, "**", name)]),
		...CREDENTIAL_RELATIVE_PATHS.map((path) => join(root, ...path.split("/"))),
		...discoverSensitiveProjectPaths(root),
	];
	const externalDefaultWrites = [
		"/tmp/claude",
		"/private/tmp/claude",
		join(homedir(), ".npm", "_logs"),
		join(homedir(), ".claude", "debug"),
	];
	return {
		network: {
			allowedDomains: [],
			deniedDomains: [],
			strictAllowlist: false,
			allowAllUnixSockets: false,
			allowLocalBinding: true,
		},
		filesystem: {
			denyRead: [...deniedRegions, ...sensitive],
			allowRead: [root, ...trustedReadRoots, ...macOSXcrunCachePaths()],
			allowWrite: [
				...(access === "write" ? [root] : []),
				...(options.runtimeTmp ? [options.runtimeTmp] : []),
				...macOSXcrunCachePaths(),
			],
			denyWrite: [...externalDefaultWrites, ...sensitive],
			allowGitConfig: true,
		},
		credentials: {
			envVars: secretEnvironmentNames(environment).map((name) => ({ mode: "deny", name })),
		},
		enableWeakerNestedSandbox: false,
	};
}

async function usableRuntimeCandidate(root, candidate) {
	const info = await resolveBoundaryPath(root, candidate);
	if (!info.inside) return undefined;
	await mkdir(info.lexicalPath, { recursive: true, mode: 0o700 });
	const finalPath = await realpath(info.lexicalPath);
	return isWithinRoot(root, finalPath) ? finalPath : undefined;
}

export async function resolveProjectRoot(root) {
	let canonicalRoot = await realpath(resolve(root));
	if (existsSync(join(canonicalRoot, ".companion-root"))) return canonicalRoot;
	let cursor = canonicalRoot;
	while (true) {
		try {
			await stat(join(cursor, ".git"));
			canonicalRoot = cursor;
			break;
		} catch {
			const parent = dirname(cursor);
			if (parent === cursor) break;
			cursor = parent;
		}
	}
	return canonicalRoot;
}

export async function prepareBoundaryRuntime(root) {
	const canonicalRoot = await resolveProjectRoot(root);
	assertWslWorkspaceBoundary(canonicalRoot);
	const runtimeTmp = await usableRuntimeCandidate(canonicalRoot, join(canonicalRoot, "tmp", "pi"));
	if (!runtimeTmp) throw new Error("Could not create a project-local runtime directory without crossing the project boundary");

	return { root: canonicalRoot, runtimeTmp };
}

export function likelySandboxDenial(output) {
	return /(?:operation not permitted|permission denied|file-(?:read-data|write[^ ]*)|network-outbound)/i.test(output);
}

export async function ensureProjectLocalStateExcluded(root, options = {}) {
	const cwd = resolve(root);
	const environment = sanitizeBoundaryEnvironment(options.environment ?? process.env);
	const probes = [[".pi/research/experiments.jsonl", "/.pi/"], ["tmp/pi/output.log", "/tmp/pi/"]];
	const [revParseResult, checkIgnoreResult] = await Promise.allSettled([
		execFileAsync("git", ["rev-parse", "--is-inside-work-tree", "--git-path", "info/exclude"], {
			cwd,
			env: environment,
			timeout: 5000,
			maxBuffer: 4096,
		}),
		execFileAsync("git", ["check-ignore", "--no-index", ...probes.map(([probe]) => probe)], {
			cwd,
			env: environment,
			timeout: 5000,
			maxBuffer: 4096,
		}),
	]);
	if (revParseResult.status === "rejected") {
		return { status: "not-git", changed: false, path: null };
	}
	const revLines = revParseResult.value.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	if (revLines[0] !== "true") {
		return { status: "not-git", changed: false, path: null };
	}
	const ignored = new Set();
	if (checkIgnoreResult.status === "fulfilled") {
		for (const line of checkIgnoreResult.value.stdout.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (trimmed) ignored.add(trimmed);
		}
	} else if (checkIgnoreResult.reason?.code !== 1) {
		throw checkIgnoreResult.reason;
	}
	const missing = probes.filter(([probe]) => !ignored.has(probe)).map(([, rule]) => rule);
	if (!missing.length) return { status: "already-ignored", changed: false, path: null };

	const reportedPath = revLines[1];
	if (!reportedPath) throw new Error("Git did not report an info/exclude path");
	const excludePath = isAbsolute(reportedPath) ? reportedPath : resolve(cwd, reportedPath);
	await mkdir(dirname(excludePath), { recursive: true, mode: 0o700 });
	const current = await readFile(excludePath, "utf8").catch((error) => {
		if (error?.code === "ENOENT") return "";
		throw error;
	});
	const prefix = current && !current.endsWith("\n") ? "\n" : "";
	await appendFile(excludePath, `${prefix}# Research Pi local runtime state\n${missing.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
	return { status: "added", changed: true, path: excludePath };
}
