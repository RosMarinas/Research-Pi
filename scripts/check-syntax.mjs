#!/usr/bin/env node
import ts from "typescript";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const SHELL_SH_FILES = [
	"run-pi.sh",
	"run-pi-traced.sh",
	"install-user.sh",
	"integrations/ghostty-ssh/install.sh",
];
const SHELL_BASH_FILES = [
	"integrations/ghostty-ssh/shell-integration.sh",
];
const SCAN_ROOTS = [
	"bin",
	".pi/lib",
	".pi/extensions",
	"web",
	"scripts",
	"integrations/vscode-terminal",
	"integrations/antigravity",
];
const SKIP_DIRS = new Set(["dist", "vendor", ".local", "node_modules"]);
const CHECK_EXT_RE = /\.(?:mjs|js|cjs|ts)$/;
const TEST_FILE_RE = /\.test\.(?:mjs|js|cjs|ts)$/;
const CONCURRENCY = 16;

function collectSourceFiles(rootDir) {
	// Local demos and experiments ignored by Git are not shipped sources.
	const sources = existsSync(join(rootDir, ".git")) ? new Set(
		execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...SCAN_ROOTS],
			{ cwd: rootDir, encoding: "utf8" }).split("\0").filter(Boolean).map(name => join(rootDir, name))
	) : null;
	const files = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name)) continue;
				walk(join(dir, entry.name));
			} else if (entry.isFile()) {
				if (!CHECK_EXT_RE.test(entry.name) || TEST_FILE_RE.test(entry.name)) continue;
				const path = join(dir, entry.name);
				if (!sources || sources.has(path)) files.push(path);
			}
		}
	};
	for (const sub of SCAN_ROOTS) {
		const target = join(rootDir, sub);
		if (existsSync(target)) walk(target);
	}
	return files.sort();
}

async function runBounded(items, limit, worker) {
	let idx = 0;
	const failures = [];
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (idx < items.length) {
			const item = items[idx++];
			try {
				await worker(item);
			} catch (error) {
				failures.push({ item, error });
			}
		}
	});
	await Promise.all(runners);
	return failures;
}

// 1. Ensure Pi Core source preparation is current
execFileSync(process.execPath, [join(ROOT, "scripts/prepare-pi.mjs")], { cwd: ROOT, stdio: "inherit" });

// sh -n checks only its first script argument. Native Windows needs neither shell.
let shellCount = 0;
if (process.platform !== "win32") {
	for (const [shell, files] of [["sh", SHELL_SH_FILES], ["bash", SHELL_BASH_FILES]]) {
		for (const file of files) {
			if (!existsSync(join(ROOT, file))) continue;
			execFileSync(shell, ["-n", file], { cwd: ROOT, stdio: "inherit" });
			shellCount++;
		}
	}
}

// 3. Parallel `node --check` across all discovered JS/MJS/CJS/TS modules
const sourceFiles = collectSourceFiles(ROOT);
const failures = await runBounded(sourceFiles, CONCURRENCY, async (file) => {
	await execFileAsync(process.execPath, ["--check", file], { cwd: ROOT });
});

if (failures.length) {
	for (const { item, error } of failures) {
		process.stderr.write(`Syntax check failed: ${relative(ROOT, item)}\n${error.stderr || error.message}\n`);
	}
	process.exit(1);
}

// Check names and exports even in command handlers that are rarely invoked.
const program = ts.createProgram(sourceFiles, {
	allowJs: true, checkJs: true, allowImportingTsExtensions: true, noEmit: true,
	skipLibCheck: true, strict: false, types: ["node"],
	module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ESNext,
});
const bindingErrors = new Set([1361, 2304, 2305, 2440, 2448, 2459, 2552, 2614, 2724, 18004]);
const diagnostics = sourceFiles.flatMap(path =>
	program.getSemanticDiagnostics(program.getSourceFile(path)).filter(d => bindingErrors.has(d.code))
);
if (diagnostics.length) {
	process.stderr.write(ts.formatDiagnostics(diagnostics, {
		getCurrentDirectory: () => ROOT, getCanonicalFileName: p => p, getNewLine: () => "\n",
	}));
	process.exit(1);
}
console.log(`Syntax and binding checks passed for ${sourceFiles.length} modules and ${shellCount} shell scripts.`);
