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
import { listNativeRuntimes } from "../.pi/lib/native-runtime-launcher.mjs";

const runFile = promisify(execFile);
const LAUNCH_LABEL = "com.research-pi.web";
const LEGACY_LAUNCH_LABEL = "com.research-pi.ui";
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
  stateRoot,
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
  const stateDirEntry = stateRoot
    ? `\n    <key>RESEARCH_PI_STATE_DIR</key>\n    <string>${escapeXml(stateRoot)}</string>`
    : "";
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
    <string>${escapeXml(installRoot)}</string>${stateDirEntry}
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
    local: false,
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
    else if (arg === "--local") opts.local = true;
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
  if (opts.tailscale && opts.local) {
    throw new Error("Cannot combine --tailscale and --local");
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error("Invalid --port value: " + opts.port);
  }
  if (
    !Number.isInteger(opts.httpsPort) ||
    opts.httpsPort < 1 ||
    opts.httpsPort > 65535
  ) {
    throw new Error("Invalid --https-port value: " + opts.httpsPort);
  }
  return { opts, rest };
}

function buildServerArgs(opts) {
  const args = ["--port", String(opts.port)];
  if (opts.tailscale) args.push("--tailscale");
  if (opts.httpsPortSpecified) {
    args.push("--https-port", String(opts.httpsPort));
  }
  if (opts.autoHttpsPort) args.push("--auto-https-port");
  return args;
}

function printHelp() {
  process.stdout.write(`Usage:
  pi web [start] [--tailscale|--local] [--port <n>] [--https-port <n>] [--auto-https-port] [--open] [--foreground]
  pi web status [--json]
  pi web stop
  pi web restart [start options...]
  pi web autostart <enable|disable|status> [--tailscale|--local] [--port <n>] [--https-port <n>] [--auto-https-port]
`);
}

function plistPath(label = LAUNCH_LABEL) {
  return join(homedir(), "Library", "LaunchAgents", label + ".plist");
}

async function launchdStatus() {
  if (process.platform !== "darwin") {
    return { supported: false, installed: false, loaded: false };
  }
  const path = plistPath(LAUNCH_LABEL);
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

async function buildTailscaleAccessUrl(state, stateRoot) {
  if (!state?.tailscaleUrl) return null;
  const token = await persistentUiToken(stateRoot).catch(() => null);
  return `${state.tailscaleUrl}${token ? "/#token=" + token : ""}`;
}

async function printRunningState(state, stateRoot, logPath) {
  const tailscaleAccessUrl = await buildTailscaleAccessUrl(state, stateRoot);
  process.stdout.write(`Research Pi Web Hub: running (PID ${state.pid})\n`);
  process.stdout.write(`Mode: ${state.mode}\n`);
  process.stdout.write(`Local URL: ${state.localUrl}\n`);
  if (tailscaleAccessUrl) {
    process.stdout.write(`Tailscale URL: ${tailscaleAccessUrl}\n`);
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

export async function ensureWebHub({
  stateRoot,
  installRoot,
  serverPath = join(dirname(fileURLToPath(import.meta.url)), "server.mjs"),
  port = 8174,
  portSpecified = false,
  tailscale = false,
  httpsPort = 8443,
  httpsPortSpecified = false,
  autoHttpsPort = false,
  foreground = false,
  preferExisting = true,
  quiet = false,
  open = false,
}) {
  const logPath = join(stateRoot, "web-ui", "server.log");
  const existing = await readUiState(stateRoot);
  if (existing && isPidAlive(existing.pid)) {
    const wantedMode = tailscale ? "tailscale" : "local";
    if (
      !preferExisting &&
      (existing.mode !== wantedMode ||
        (portSpecified && existing.port !== port))
    ) {
      throw new Error(
        `Web Hub is already running (${existing.mode} on port ${existing.port}). Run "pi web restart" to apply new options.`,
      );
    }
    const tailscaleAccessUrl = await buildTailscaleAccessUrl(existing, stateRoot);
    if (!quiet) await printRunningState(existing, stateRoot, logPath);
    if (open && process.platform === "darwin") {
      await runFile("/usr/bin/open", [existing.localUrl]).catch(() => {});
    }
    return { state: existing, started: false, tailscaleAccessUrl };
  }

  const serverArgs = buildServerArgs({
    port,
    tailscale,
    httpsPort,
    httpsPortSpecified,
    autoHttpsPort,
  });
  const env = {
    ...process.env,
    RESEARCH_PI_INSTALL: installRoot,
    RESEARCH_PI_STATE_DIR: stateRoot,
  };

  if (foreground) {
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
    return { state: null, started: false, tailscaleAccessUrl: null };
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
        `Web Hub failed to start (code ${exited.code ?? exited.signal}).${tail ? "\n" + tail : ""}`,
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
    if (child?.pid && !exited && isPidAlive(child.pid)) {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {}
      const killDeadline = Date.now() + 2000;
      while (Date.now() < killDeadline && isPidAlive(child.pid)) {
        await sleep(100);
      }
      if (isPidAlive(child.pid)) {
        try {
          process.kill(child.pid, "SIGKILL");
        } catch {}
      }
    }
    if (child?.pid) {
      await removeUiStateIfOwned(stateRoot, child.pid).catch(() => {});
    }
    throw new Error(`Timed out waiting for Web Hub to start. Check ${logPath}`);
  }
  const tailscaleAccessUrl = await buildTailscaleAccessUrl(state, stateRoot);
  if (!quiet) await printRunningState(state, stateRoot, logPath);
  if (open && process.platform === "darwin") {
    await runFile("/usr/bin/open", [state.localUrl]).catch(() => {});
  }
  return { state, started: true, tailscaleAccessUrl };
}

export async function runWebCommand(argv = [], context = {}) {
  const { opts, rest } = parseUiFlags(argv);
  if (opts.help || rest[0] === "help") {
    printHelp();
    return;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const installRoot = context.installRoot || (await resolveInstallRoot(here));
  const stateRoot =
    context.stateRoot ||
    process.env.RESEARCH_PI_STATE_DIR ||
    join(installRoot, ".pi");
  const serverPath = join(here, "server.mjs");
  const webDefaults = context.webDefaults || {};
  const subcommand = rest[0] || "start";

  const resolvedPort = opts.portSpecified
    ? opts.port
    : webDefaults.port > 0
      ? webDefaults.port
      : opts.port;
  const resolvedTailscale = opts.local
    ? false
    : opts.tailscale || webDefaults.mode === "tailscale";
  const resolvedHttpsPort = opts.httpsPortSpecified
    ? opts.httpsPort
    : webDefaults.httpsPort > 0
      ? webDefaults.httpsPort
      : opts.httpsPort;

  if (subcommand === "status") {
    const state = await readUiState(stateRoot);
    const running = Boolean(state && isPidAlive(state.pid));
    const tailscaleAccessUrl = running
      ? await buildTailscaleAccessUrl(state, stateRoot)
      : null;
    const autostart = await launchdStatus();
    const hosts = await listNativeRuntimes(stateRoot).catch(() => []);
    const payload = {
      running,
      state: running ? state : null,
      tailscaleAccessUrl,
      autostart,
      hosts: hosts.map((h) => ({
        id: h.id,
        pid: h.pid,
        cwd: h.cwd,
        ready: Boolean(h.state?.ready),
        idle: Boolean(h.state?.idle),
        sessionId: h.state?.sessionId ?? null,
      })),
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
      process.stdout.write("Research Pi Web Hub: stopped\n");
    }
    process.stdout.write(
      `Runtime Hosts: ${hosts.length} running${hosts.length ? " (use 'pi ps' to list)" : ""}\n`,
    );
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
      stopped
        ? "Stopped Research Pi Web Hub (background Runtime Hosts continue running)\n"
        : "Research Pi Web Hub is not running\n",
    );
    return;
  }

  if (subcommand === "restart") {
    const previous = await readUiState(stateRoot);
    await stopServer(stateRoot);
    await ensureWebHub({
      stateRoot,
      installRoot,
      serverPath,
      port: opts.portSpecified
        ? opts.port
        : previous?.port || resolvedPort,
      portSpecified: opts.portSpecified,
      tailscale: opts.local
        ? false
        : opts.tailscale ||
          (previous
            ? previous.mode === "tailscale"
            : webDefaults.mode === "tailscale"),
      httpsPort: opts.httpsPortSpecified
        ? opts.httpsPort
        : previous?.tailscaleHttpsPort || resolvedHttpsPort,
      httpsPortSpecified:
        opts.httpsPortSpecified || Boolean(previous?.tailscaleHttpsPort),
      autoHttpsPort: opts.autoHttpsPort,
      foreground: opts.foreground,
      open: opts.open,
      preferExisting: false,
    });
    return;
  }

  if (subcommand === "start") {
    await ensureWebHub({
      stateRoot,
      installRoot,
      serverPath,
      port: resolvedPort,
      portSpecified: opts.portSpecified,
      tailscale: resolvedTailscale,
      httpsPort: resolvedHttpsPort,
      httpsPortSpecified: opts.httpsPortSpecified,
      autoHttpsPort: opts.autoHttpsPort,
      foreground: opts.foreground,
      open: opts.open,
      preferExisting: false,
    });
    return;
  }

  if (subcommand === "autostart") {
    if (process.platform !== "darwin") {
      throw new Error("LaunchAgent autostart is only supported on macOS");
    }
    const action = rest[1] || "status";
    const file = plistPath(LAUNCH_LABEL);
    const legacyFile = plistPath(LEGACY_LAUNCH_LABEL);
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
      await runFile("launchctl", ["bootout", domain, legacyFile]).catch(() => {});
      await rm(file, { force: true });
      await rm(legacyFile, { force: true });
      process.stdout.write("Disabled Research Pi Web Hub autostart\n");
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
        stateRoot,
        logPath,
        args: buildServerArgs({
          port: resolvedPort,
          tailscale: resolvedTailscale,
          httpsPort: resolvedHttpsPort,
          httpsPortSpecified: opts.httpsPortSpecified,
          autoHttpsPort: opts.autoHttpsPort,
        }),
      });
      await runFile("launchctl", ["bootout", domain, legacyFile]).catch(() => {});
      await rm(legacyFile, { force: true });
      await writeFile(file, plist, { mode: 0o644 });
      await chmod(file, 0o644);
      await runFile("launchctl", ["bootout", domain, file]).catch(() => {});
      await runFile("launchctl", ["bootstrap", domain, file]);
      process.stdout.write(
        `Enabled Research Pi Web Hub autostart\nPlist: ${file}\nLog: ${logPath}\n`,
      );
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
    throw new Error("Usage: pi web autostart <enable|disable|status>");
  }

  throw new Error(
    `Unknown web subcommand: ${subcommand}. Run "pi web --help" for usage.`,
  );
}
