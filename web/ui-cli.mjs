import { execFile, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  isPidAlive,
  persistentUiToken,
  readUiState,
  removeUiStateIfOwned,
  resolveInstallRoot,
} from "./ui-auth.mjs";

const runFile = promisify(execFile);
const LAUNCH_LABEL = "com.research-pi.ui";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildLaunchAgentPlist({
  label = LAUNCH_LABEL,
  nodePath = process.execPath,
  serverPath,
  installRoot,
  logPath,
  args = [],
}) {
  const programArgs = [nodePath, serverPath, ...args]
    .map((item) => `    <string>${escapeXml(item)}</string>`)
    .join("\n");
  const pathValue = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/Applications/Tailscale.app/Contents/MacOS",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(installRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(pathValue)}</string>
    <key>RESEARCH_PI_INSTALL</key>
    <string>${escapeXml(installRoot)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`;
}

function parseUiFlags(argv) {
  const opts = {
    port: 8174,
    portSpecified: false,
    tailscale: false,
    httpsPort: 8443,
    httpsPortSpecified: false,
    autoHttpsPort: false,
    open: false,
    foreground: false,
    json: false,
    help: false,
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--tailscale") opts.tailscale = true;
    else if (arg === "--auto-https-port") opts.autoHttpsPort = true;
    else if (arg === "--open") opts.open = true;
    else if (arg === "--foreground") opts.foreground = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i]);
      opts.portSpecified = true;
    } else if (arg.startsWith("--port=")) {
      opts.port = Number(arg.slice(7));
      opts.portSpecified = true;
    } else if (arg === "--https-port" && argv[i + 1]) {
      opts.httpsPort = Number(argv[++i]);
      opts.httpsPortSpecified = true;
    } else if (arg.startsWith("--https-port=")) {
      opts.httpsPort = Number(arg.slice(13));
      opts.httpsPortSpecified = true;
    } else if (arg.startsWith("-")) {
      throw new Error("Unknown option: " + arg);
    } else {
      rest.push(arg);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535)
    throw new Error("Invalid --port value: " + opts.port);
  if (
    !Number.isInteger(opts.httpsPort) ||
    opts.httpsPort < 1 ||
    opts.httpsPort > 65535
  )
    throw new Error("Invalid --https-port value: " + opts.httpsPort);
  return { opts, rest };
}

function buildServerArgs(opts) {
  const args = ["--port", String(opts.port)];
  if (opts.tailscale) args.push("--tailscale");
  if (opts.httpsPortSpecified)
    args.push("--https-port", String(opts.httpsPort));
  if (opts.autoHttpsPort) args.push("--auto-https-port");
  return args;
}

function printHelp() {
  process.stdout.write(`Usage:
  ./run-pi.sh ui [start] [--tailscale] [--port <n>] [--https-port <n>] [--auto-https-port] [--open] [--foreground]
  ./run-pi.sh ui status [--json]
  ./run-pi.sh ui stop
  ./run-pi.sh ui restart [start options...]
  ./run-pi.sh ui autostart <enable|disable|status> [--tailscale] [--port <n>] [--https-port <n>] [--auto-https-port]
`);
}

function plistPath() {
  return join(homedir(), "Library", "LaunchAgents", LAUNCH_LABEL + ".plist");
}

async function launchdStatus() {
  if (process.platform !== "darwin")
    return { supported: false, installed: false, loaded: false };
  const path = plistPath();
  let installed = false;
  try {
    await readFile(path, "utf8");
    installed = true;
  } catch {}
  let loaded = false;
  if (typeof process.getuid === "function") {
    try {
      await runFile("launchctl", [
        "print",
        `gui/${process.getuid()}/${LAUNCH_LABEL}`,
      ]);
      loaded = true;
    } catch {}
  }
  return { supported: true, installed, loaded, plistPath: path };
}

async function printRunningState(state, stateRoot, logPath) {
  const token = state.tailscaleUrl
    ? await persistentUiToken(stateRoot).catch(() => null)
    : null;
  process.stdout.write(`Research Pi Web UI: running (PID ${state.pid})\n`);
  process.stdout.write(`Mode: ${state.mode}\n`);
  process.stdout.write(`Local URL: ${state.localUrl}\n`);
  if (state.tailscaleUrl) {
    process.stdout.write(
      `Tailscale URL: ${state.tailscaleUrl}${token ? "/#token=" + token : ""}\n`,
    );
  }
  if (logPath) process.stdout.write(`Log: ${logPath}\n`);
}

async function stopServer(stateRoot) {
  const state = await readUiState(stateRoot);
  if (!state) return false;
  if (!isPidAlive(state.pid)) {
    await removeUiStateIfOwned(stateRoot, state.pid);
    return false;
  }
  try {
    process.kill(state.pid, "SIGTERM");
  } catch {
    await removeUiStateIfOwned(stateRoot, state.pid);
    return false;
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isPidAlive(state.pid)) await sleep(100);
  if (isPidAlive(state.pid)) {
    try {
      process.kill(state.pid, "SIGKILL");
    } catch {}
  }
  await removeUiStateIfOwned(stateRoot, state.pid);
  return true;
}

async function startServer({ opts, stateRoot, serverPath, installRoot }) {
  const existing = await readUiState(stateRoot);
  const logPath = join(stateRoot, "web-ui", "server.log");
  if (existing && isPidAlive(existing.pid)) {
    const wantedMode = opts.tailscale ? "tailscale" : "local";
    if (
      existing.mode !== wantedMode ||
      (opts.portSpecified && existing.port !== opts.port)
    ) {
      throw new Error(
        `Web UI is already running (${existing.mode} on port ${existing.port}). Run "./run-pi.sh ui restart" to apply new options.`,
      );
    }
    await printRunningState(existing, stateRoot, logPath);
    if (opts.open && process.platform === "darwin") {
      await runFile("/usr/bin/open", [existing.localUrl]).catch(() => {});
    }
    return;
  }

  const serverArgs = buildServerArgs(opts);
  const env = { ...process.env, RESEARCH_PI_INSTALL: installRoot };

  if (opts.foreground) {
    await new Promise((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [serverPath, ...serverArgs], {
        cwd: installRoot,
        env,
        stdio: "inherit",
      });
      child.on("error", rejectRun);
      child.on("exit", (code, signal) => {
        if (signal) return rejectRun(new Error(`Server exited via ${signal}`));
        process.exitCode = code ?? 0;
        resolveRun();
      });
    });
    return;
  }

  await mkdir(join(stateRoot, "web-ui"), { recursive: true, mode: 0o700 });
  const logFd = openSync(logPath, "a", 0o600);
  let exited = null;
  let child;
  try {
    child = spawn(process.execPath, [serverPath, ...serverArgs], {
      cwd: installRoot,
      env,
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.once("exit", (code, signal) => {
      exited = { code, signal };
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }

  const deadline = Date.now() + 20000;
  let state = null;
  while (Date.now() < deadline) {
    if (exited) {
      const tail = (await readFile(logPath, "utf8").catch(() => ""))
        .trim()
        .split(/\r?\n/)
        .slice(-10)
        .join("\n");
      throw new Error(
        `Web UI failed to start (code ${exited.code ?? exited.signal}).${tail ? "\n" + tail : ""}`,
      );
    }
    const candidate = await readUiState(stateRoot);
    if (candidate?.pid === child.pid && isPidAlive(child.pid)) {
      state = candidate;
      break;
    }
    await sleep(150);
  }
  if (!state) {
    throw new Error(`Timed out waiting for Web UI to start. Check ${logPath}`);
  }
  await printRunningState(state, stateRoot, logPath);
  if (opts.open && process.platform === "darwin") {
    await runFile("/usr/bin/open", [state.localUrl]).catch(() => {});
  }
}

export async function runUiCommand(argv = []) {
  const { opts, rest } = parseUiFlags(argv);
  if (opts.help || rest[0] === "help") {
    printHelp();
    return;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const installRoot = await resolveInstallRoot(here);
  const stateRoot = join(installRoot, ".pi");
  const serverPath = join(here, "server.mjs");
  const subcommand = rest[0] || "start";

  if (subcommand === "status") {
    const state = await readUiState(stateRoot);
    const running = Boolean(state && isPidAlive(state.pid));
    const token =
      running && state.tailscaleUrl
        ? await persistentUiToken(stateRoot).catch(() => null)
        : null;
    const autostart = await launchdStatus();
    const payload = {
      running,
      state: running ? state : null,
      tailscaleAccessUrl:
        running && state.tailscaleUrl && token
          ? `${state.tailscaleUrl}/#token=${token}`
          : null,
      autostart,
    };
    if (opts.json) {
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
      return;
    }
    if (running) {
      await printRunningState(
        state,
        stateRoot,
        join(stateRoot, "web-ui", "server.log"),
      );
    } else {
      process.stdout.write("Research Pi Web UI: stopped\n");
    }
    if (autostart.supported) {
      process.stdout.write(
        `Autostart (LaunchAgent): ${autostart.loaded ? "enabled and loaded" : autostart.installed ? "installed (not loaded)" : "disabled"}\n`,
      );
    }
    return;
  }

  if (subcommand === "stop") {
    const stopped = await stopServer(stateRoot);
    process.stdout.write(
      stopped ? "Stopped Research Pi Web UI\n" : "Research Pi Web UI is not running\n",
    );
    return;
  }

  if (subcommand === "restart") {
    const previous = await readUiState(stateRoot);
    await stopServer(stateRoot);
    const merged = {
      ...opts,
      port: opts.portSpecified ? opts.port : (previous?.port || opts.port),
      tailscale: opts.tailscale || previous?.mode === "tailscale",
      httpsPort: opts.httpsPortSpecified
        ? opts.httpsPort
        : (previous?.tailscaleHttpsPort || opts.httpsPort),
    };
    await startServer({ opts: merged, stateRoot, serverPath, installRoot });
    return;
  }

  if (subcommand === "start") {
    await startServer({ opts, stateRoot, serverPath, installRoot });
    return;
  }

  if (subcommand === "autostart") {
    if (process.platform !== "darwin") {
      throw new Error("LaunchAgent autostart is only supported on macOS");
    }
    const action = rest[1] || "status";
    const file = plistPath();
    const domain = `gui/${process.getuid()}`;
    if (action === "status") {
      const status = await launchdStatus();
      process.stdout.write(
        `Autostart: ${status.loaded ? "enabled and loaded" : status.installed ? "installed (not loaded)" : "disabled"}\nPlist: ${file}\n`,
      );
      return;
    }
    if (action === "disable") {
      await runFile("launchctl", ["bootout", domain, file]).catch(() => {});
      await rm(file, { force: true });
      process.stdout.write("Disabled Research Pi Web UI autostart\n");
      return;
    }
    if (action === "enable") {
      await mkdir(dirname(file), { recursive: true, mode: 0o755 });
      await mkdir(join(stateRoot, "web-ui"), { recursive: true, mode: 0o700 });
      const logPath = join(stateRoot, "web-ui", "launchd.log");
      const plist = buildLaunchAgentPlist({
        label: LAUNCH_LABEL,
        nodePath: process.execPath,
        serverPath,
        installRoot,
        logPath,
        args: buildServerArgs(opts),
      });
      await writeFile(file, plist, { mode: 0o644 });
      await chmod(file, 0o644);
      await runFile("launchctl", ["bootout", domain, file]).catch(() => {});
      await runFile("launchctl", ["bootstrap", domain, file]);
      process.stdout.write(`Enabled Research Pi Web UI autostart\nPlist: ${file}\nLog: ${logPath}\n`);
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const state = await readUiState(stateRoot);
        if (state && isPidAlive(state.pid)) {
          await printRunningState(state, stateRoot, logPath);
          break;
        }
        await sleep(200);
      }
      return;
    }
    throw new Error("Usage: ./run-pi.sh ui autostart <enable|disable|status>");
  }

  throw new Error(
    `Unknown ui subcommand: ${subcommand}. Run "./run-pi.sh ui --help" for usage.`,
  );
}
