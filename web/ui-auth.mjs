import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const runFile = promisify(execFile);
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export async function resolveInstallRoot(here) {
  if (process.env.RESEARCH_PI_INSTALL) return process.env.RESEARCH_PI_INSTALL;
  try {
    const { stdout } = await runFile(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: here, timeout: 4000 },
    );
    const commonDir = stdout.trim();
    if (commonDir) return dirname(commonDir);
  } catch {}
  return resolve(here, "..");
}

export function secretEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function persistentUiToken(stateRoot) {
  const override = process.env.RESEARCH_PI_UI_TOKEN?.trim();
  if (override) {
    if (!TOKEN_PATTERN.test(override))
      throw new Error("Invalid RESEARCH_PI_UI_TOKEN");
    return override;
  }
  const directory = join(stateRoot, "web-ui");
  const path = join(directory, "token");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, randomBytes(32).toString("base64url") + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  await chmod(path, 0o600);
  const token = (await readFile(path, "utf8")).trim();
  if (!TOKEN_PATTERN.test(token))
    throw new Error("Invalid persisted Web UI token: " + path);
  return token;
}

export function uiStatePath(stateRoot) {
  return join(stateRoot, "web-ui", "state.json");
}

export async function readUiState(stateRoot) {
  try {
    return JSON.parse(await readFile(uiStatePath(stateRoot), "utf8"));
  } catch {
    return null;
  }
}

export async function writeUiState(stateRoot, state) {
  const directory = join(stateRoot, "web-ui");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(
    uiStatePath(stateRoot),
    JSON.stringify(state, null, 2) + "\n",
    { mode: 0o600 },
  );
  await chmod(uiStatePath(stateRoot), 0o600);
}

export async function removeUiStateIfOwned(stateRoot, pid = process.pid) {
  const current = await readUiState(stateRoot);
  if (current && current.pid !== pid) return;
  await rm(uiStatePath(stateRoot), { force: true }).catch(() => {});
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function buildAllowedOrigins({ port, tailscaleOrigin } = {}) {
  const allowed = new Map();
  if (Number.isInteger(port) && port > 0) {
    const loopback = "http://127.0.0.1:" + port;
    const localhost = "http://localhost:" + port;
    allowed.set(new URL(loopback).host, { origin: loopback, isLocal: true });
    allowed.set(new URL(localhost).host, { origin: localhost, isLocal: true });
  }
  if (tailscaleOrigin) {
    const parsed = new URL(tailscaleOrigin);
    if (parsed.protocol !== "https:")
      throw new Error("Tailscale origin must use HTTPS");
    allowed.set(parsed.host, { origin: parsed.origin, isLocal: false });
  }
  return allowed;
}

export function resolveRequestContext({
  headers = {},
  allowedOrigins,
  tailscaleLogin,
}) {
  const host = headers.host;
  const entry = allowedOrigins?.get(host);
  if (!entry) {
    const error = new Error("Unrecognized host");
    error.status = 403;
    throw error;
  }
  if (!entry.isLocal && tailscaleLogin) {
    if (headers["tailscale-user-login"] !== tailscaleLogin) {
      const error = new Error("This Tailscale identity is not allowed");
      error.status = 403;
      throw error;
    }
  }
  const proxied = Boolean(
    headers["tailscale-user-login"] || headers["x-forwarded-for"],
  );
  return {
    origin: entry.origin,
    isLocal: entry.isLocal && !proxied,
    isTailscale: !entry.isLocal,
  };
}

// Only Finder gets this exception. Serve sets X-Forwarded-For to the peer's
// Tailscale IP. A shared login alone does not identify the Hub's own Mac.
export function canRevealInFinder(ctx, headers, tailnet, platform = process.platform) {
  if (platform !== "darwin") return false;
  if (ctx.isLocal) return true;
  const ip = headers["x-forwarded-for"];
  return ctx.isTailscale && ctx.origin === tailnet?.origin &&
    Boolean(tailnet.login) && headers["tailscale-user-login"] === tailnet.login &&
    typeof ip === "string" && Array.isArray(tailnet.selfIPs) && tailnet.selfIPs.includes(ip);
}

export function uiSessionCookieName(token) {
  return (
    "rpi_hub_session_" +
    createHash("sha256").update(token).digest("hex").slice(0, 12)
  );
}

export function isAuthenticated(cookieHeader, cookieName, token) {
  const cookies = String(cookieHeader || "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  const prefix = cookieName + "=";
  return cookies.some(
    (part) =>
      part.startsWith(prefix) && secretEquals(part.slice(prefix.length), token),
  );
}

export function formatSessionCookie({
  cookieName,
  token,
  secure = false,
  clear = false,
}) {
  return (
    cookieName +
    "=" +
    (clear ? "" : token) +
    "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" +
    (clear ? "0" : "2592000") +
    (secure ? "; Secure" : "")
  );
}
