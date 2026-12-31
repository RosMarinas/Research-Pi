import { createTextPreview, displayMessage } from "../.pi/lib/acp-display-message.mjs";
import { acpActivity } from "./acp-activity.mjs";
import {sessionTransfer} from "./session-transfer.mjs";
import { createShikiService } from "./highlight-server.mjs";
import { frameTimes } from "./frame-index.mjs";
import { sessionArtifacts } from "./session-artifacts.mjs";
import { projectMedia } from "./media-server.mjs";
import { sidebarLeaderStatus } from "./status.js";
import { cloudSeries, slurmJob } from "./research-data.mjs";
import { actorEventMetadata } from "./research-events.js";
import { actorToolOutput, toolArgs, memoryHits, researchReceipt } from "./tool-activity.js";
import { listSessions, resumeSession } from "./resume.mjs";
import { createHostBridgePool } from "./host-bridge.mjs";
import { createCompanionApi } from "./companion-server.mjs";
import { buildDotsPlugin } from "./dots-plugin.mjs";
import { residentRequest } from "../.pi/lib/web-terminal.mjs";
import { createSubagentWatchClient, subagentWatchTranscript } from "../.pi/lib/subagent-watch.mjs";
import { stopNativeRuntime } from "../.pi/lib/native-runtime-launcher.mjs";
import { chooseFolder, droppedFolder } from "./folder-picker.mjs";
import {
  activeWatches,
  actorDelegationBoard,
  actorNetwork,
  actorTimeline,
  readRuntimeActionHistory,
  runtimeMailboxState,
  runtimeRows,
  experimentHistory,
} from "./runtime-panel.mjs";
import {
  cachedWorkspaceEntry,
  invalidateWorkspaceIndex,
  workspaceIndex,
} from "./worktrees.mjs";
import {
  listWorktreeFiles,
  searchWorktreeFiles,
  summarizeWorktreeChanges,
} from "./worktree-files.mjs";
import { WEB_FEED_WINDOW } from "../.pi/lib/web-feed.mjs";
import { loadFeedPage, loadSessionHistory } from "./history-server.mjs";
import { roleSettings } from "./role-settings.mjs";
import { createRequire } from "node:module";
import {
  projectFile,
  projectDocument,
  resolveProjectFiles,
  revealInFinder,
} from "./preview-server.mjs";
import http from "node:http";
import https from "node:https";
import { constants as zlibConstants, gzip, gunzip } from "node:zlib";
import {
	peerJsonRequest,
	readFederationStatus,
	readPeerTokens,
	verifyInboundPeerToken,
} from "../.pi/lib/companion-federation.mjs";
import { isSpokeRole, readTwinSettings } from "../.pi/lib/companion-settings.mjs";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, basename, join, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { projectImage, upload, download, imageType } from "./files.mjs";
import { readImageBlob, resolveMediaBlobsDir } from "../.pi/lib/session-media-blobs.mjs";
import { buildWebBundle, computeWebSourceHash } from "./build-bundle.mjs";
import { preserveActorMarkdown } from "./actor-markdown.mjs";
import {
  buildAllowedOrigins,
  canRevealInFinder,
  formatSessionCookie,
  isAuthenticated,
  persistentUiToken,
  removeUiStateIfOwned,
  resolveInstallRoot,
  resolveRequestContext,
  secretEquals,
  uiSessionCookieName,
  writeUiState,
} from "./ui-auth.mjs";

const run = promisify(execFile);
const unzip = promisify(gunzip);
const zip = promisify(gzip);
const here = dirname(fileURLToPath(import.meta.url));

export const JSON_GZIP_THRESHOLD = 4096;
export const PEER_PROXY_CONNECT_TIMEOUT_MS = 10_000;
export const PEER_PROXY_HEADER_TIMEOUT_MS = 45_000;
export const PEER_PROXY_BODY_IDLE_TIMEOUT_MS = 30_000;

export function acceptsGzip(req) {
  const header = req.headers["accept-encoding"];
  if (!header) return false;
  return String(header)
    .split(",")
    .some((part) => {
      const [encoding, q] = part.trim().split(/\s*;\s*q=/i);
      return (
        encoding.toLowerCase() === "gzip" &&
        (q === undefined || Number(q) > 0)
      );
    });
}

export function createJsonOutput(req, res, { compress = zip } = {}) {
  const canGzip = acceptsGzip(req);
  return (code, data) => {
    if (res.destroyed || res.writableEnded) return;
    const body = JSON.stringify(data);
    if (res.destroyed || res.writableEnded) return;
    if (
      body !== undefined &&
      canGzip &&
      Buffer.byteLength(body) >= JSON_GZIP_THRESHOLD
    ) {
      return (async () => {
        try {
          const compressed = await compress(Buffer.from(body), {
            level: zlibConstants.Z_BEST_SPEED,
          });
          if (res.destroyed || res.writableEnded || res.headersSent) return;
          res.writeHead(code, {
            "Content-Type": "application/json",
            "Content-Encoding": "gzip",
            "Content-Length": compressed.length,
            Vary: "Accept-Encoding",
          });
          res.end(compressed);
        } catch {
          if (res.destroyed || res.writableEnded || res.headersSent) return;
          res.writeHead(code, { "Content-Type": "application/json" });
          res.end(body);
        }
      })();
    }
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(body);
  };
}

export function proxyPeerHttp({
  req,
  res,
  targetOrigin,
  targetPath,
  search = "",
  token,
  options = {},
}) {
  return new Promise((resolveProxy) => {
    const targetUrl = new URL(`${targetPath}${search}`, targetOrigin);
    const isTls = targetUrl.protocol === "https:";
    const transport = isTls ? https : http;
    const connectTimeoutMs =
      options?.connectTimeoutMs ?? PEER_PROXY_CONNECT_TIMEOUT_MS;
    const headerTimeoutMs =
      options?.headerTimeoutMs ?? PEER_PROXY_HEADER_TIMEOUT_MS;
    const bodyIdleTimeoutMs =
      options?.bodyIdleTimeoutMs ?? PEER_PROXY_BODY_IDLE_TIMEOUT_MS;

    const headers = {};
    if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
    if (req.headers["accept"]) headers["accept"] = req.headers["accept"];
    if (req.headers["content-length"]) headers["content-length"] = req.headers["content-length"];
    if (req.headers["last-event-id"]) headers["last-event-id"] = req.headers["last-event-id"];
    headers["authorization"] = `Bearer ${token}`;

    let finished = false;
    let timeoutError = null;
    let connectTimer = null;
    let headerTimer = null;
    let bodyIdleTimer = null;
    let attachedSocket = null;
    let socketConnectEvent = null;
    let onSocketConnected = null;

    const clearConnectTimer = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (attachedSocket && socketConnectEvent && onSocketConnected) {
        attachedSocket.off?.(socketConnectEvent, onSocketConnected);
      }
      attachedSocket = null;
      socketConnectEvent = null;
      onSocketConnected = null;
    };

    const clearHeaderTimer = () => {
      if (headerTimer) {
        clearTimeout(headerTimer);
        headerTimer = null;
      }
    };

    const clearBodyIdleTimer = () => {
      if (bodyIdleTimer) {
        clearTimeout(bodyIdleTimer);
        bodyIdleTimer = null;
      }
    };

    const clearAllTimers = () => {
      clearConnectTimer();
      clearHeaderTimer();
      clearBodyIdleTimer();
    };

    const done = () => {
      if (finished) return;
      finished = true;
      clearAllTimers();
      resolveProxy();
    };

    const requestOptions = { method: req.method, headers };
    if (options?.agent !== undefined) requestOptions.agent = options.agent;

    const upstream = transport.request(targetUrl, requestOptions, (upRes) => {
      clearConnectTimer();
      clearHeaderTimer();
      const outHeaders = {};
      for (const key of ["content-type", "cache-control", "content-disposition", "content-length"]) {
        if (upRes.headers[key] !== undefined) outHeaders[key] = upRes.headers[key];
      }
      const isSse = String(upRes.headers["content-type"] || "").toLowerCase().includes("text/event-stream");
      upstream.setTimeout(0);
      upRes.socket?.setTimeout?.(0);
      if (isSse) {
        outHeaders["cache-control"] ??= "no-cache";
        clearBodyIdleTimer();
      }
      if (!res.headersSent) {
        res.writeHead(upRes.statusCode || 502, outHeaders);
        res.flushHeaders?.();
      }
      const resetBodyIdleTimer = () => {
        clearBodyIdleTimer();
        if (finished || isSse || bodyIdleTimeoutMs <= 0) return;
        bodyIdleTimer = setTimeout(() => {
          if (finished) return;
          timeoutError = "Peer response body timed out";
          clearAllTimers();
          const err = new Error(timeoutError);
          upRes.destroy(err);
          upstream.destroy(err);
          res.destroy();
          done();
        }, bodyIdleTimeoutMs);
      };
      upRes.pipe(res);
      if (!isSse && bodyIdleTimeoutMs > 0) {
        resetBodyIdleTimer();
        upRes.on("data", resetBodyIdleTimer);
      }
      upRes.on("end", () => {
        clearAllTimers();
        done();
      });
      upRes.on("close", () => {
        clearAllTimers();
        done();
      });
      upRes.on("error", () => {
        clearAllTimers();
        res.destroy();
        done();
      });
    });

    if (connectTimeoutMs > 0) {
      connectTimer = setTimeout(() => {
        if (finished) return;
        timeoutError = "Peer connect timed out";
        clearAllTimers();
        req.unpipe?.(upstream);
        upstream.destroy(new Error(timeoutError));
      }, connectTimeoutMs);
    }

    if (headerTimeoutMs > 0) {
      headerTimer = setTimeout(() => {
        if (finished) return;
        timeoutError = "Peer response headers timed out";
        clearAllTimers();
        req.unpipe?.(upstream);
        upstream.destroy(new Error(timeoutError));
      }, headerTimeoutMs);
    }

    const handleSocket = (socket) => {
      if (finished) return;
      if (socket.connecting) {
        attachedSocket = socket;
        socketConnectEvent = isTls ? "secureConnect" : "connect";
        onSocketConnected = () => clearConnectTimer();
        socket.once(socketConnectEvent, onSocketConnected);
      } else {
        clearConnectTimer();
      }
    };
    upstream.on("socket", handleSocket);
    if (upstream.socket) handleSocket(upstream.socket);

    upstream.on("error", (err) => {
      clearAllTimers();
      req.unpipe?.(upstream);
      if (!res.headersSent && !res.destroyed && !res.writableEnded) {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            error:
              timeoutError ||
              `Hub connection failed: ${err?.message || "network error"}`,
          }),
        );
      } else {
        res.destroy();
      }
      done();
    });

    upstream.on("close", () => {
      clearAllTimers();
    });

    req.on("close", () => {
      if (!req.complete && !finished) {
        clearAllTimers();
        req.unpipe?.(upstream);
        upstream.destroy();
        done();
      }
    });

    req.on("error", () => {
      if (!finished) {
        clearAllTimers();
        req.unpipe?.(upstream);
        upstream.destroy();
        done();
      }
    });

    res.on("finish", done);
    res.on("close", () => {
      if (!res.writableEnded && !finished) {
        clearAllTimers();
        req.unpipe?.(upstream);
        upstream.destroy();
        done();
      }
    });

    if (req.method === "GET" || req.method === "HEAD") {
      upstream.end();
    } else {
      req.pipe(upstream);
    }
  });
}

async function startServer() {
const install = await resolveInstallRoot(here);
const root = process.env.RESEARCH_PI_STATE_DIR || join(install, ".pi");
const companionDir = join(root, "memory", "companion");
const companion = createCompanionApi({ install, stateRoot: root });
const projectPaths = { harnessRoot: install, stateRoot: root, memoryDir: join(root, "memory"), agentDir: join(root, "agent") };
const highlightCode = createShikiService(install);
const bridges = createHostBridgePool({ stateRoot: root });

// A Host started before its worktree was bound can keep reporting an empty
// roster until it exits. Let it finish its jobs. Only recover reads here.
const branchWatches = new WeakMap();
async function branchWatch({ record }) {
  let watch = branchWatches.get(record);
  if (!watch) {
    watch = await createSubagentWatchClient({ cwd: record.cwd, stateRoot: root });
    if (!watch.runtime.branchId) return null;
    branchWatches.set(record, watch);
  }
  return watch;
}

function runHostCommand(args) {
  return run(process.execPath, [join(install, "bin", "pi.mjs"), ...args], {
    cwd: install,
    env: { ...process.env, RESEARCH_PI_STATE_DIR: root, RESEARCH_PI_DEV_MODE: root === join(install, ".pi") ? "1" : "0" },
    timeout: 90000,
  });
}

function parseServerArgs(argv) {
  let port = Number(process.env.PORT || 8174);
  let tailscale = process.env.RESEARCH_PI_UI_TAILSCALE === "1";
  let httpsPort = Number(process.env.RESEARCH_PI_UI_HTTPS_PORT || 8443);
  let autoHttpsPort = process.env.RESEARCH_PI_UI_AUTO_HTTPS_PORT === "1";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tailscale") tailscale = true;
    else if (arg === "--auto-https-port") autoHttpsPort = true;
    else if (arg === "--port" && argv[i + 1]) port = Number(argv[++i]);
    else if (arg.startsWith("--port=")) port = Number(arg.slice(7));
    else if (arg === "--https-port" && argv[i + 1]) httpsPort = Number(argv[++i]);
    else if (arg.startsWith("--https-port=")) httpsPort = Number(arg.slice(13));
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("Invalid port: " + port);
  if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535)
    throw new Error("Invalid HTTPS port: " + httpsPort);
  return { port, tailscale, httpsPort, autoHttpsPort };
}

const serverConfig = parseServerArgs(process.argv.slice(2));
const uiToken = await persistentUiToken(root);
const sessionCookieName = uiSessionCookieName(uiToken);
let tailnet = null;
let tailscaleLib = null;
if (serverConfig.tailscale) {
  try {
    tailscaleLib = await import(
      pathToFileURL(join(install, ".pi/lib/web-tailscale.mjs")).href
    );
  } catch {
    tailscaleLib = await import("../.pi/lib/web-tailscale.mjs");
  }
  tailnet = await tailscaleLib.inspectWebTailnet({
    httpsPort: serverConfig.httpsPort,
    localPort: serverConfig.port,
    chooseAvailable: serverConfig.autoHttpsPort,
  });
}
let allowedOrigins =
  serverConfig.port > 0
    ? buildAllowedOrigins({
        port: serverConfig.port,
        tailscaleOrigin: tailnet?.origin,
      })
    : new Map();
function ensureAllowedOrigins() {
  if (!allowedOrigins.size) {
    const addr = server.address();
    if (addr && typeof addr === "object" && addr.port) {
      allowedOrigins = buildAllowedOrigins({
        port: addr.port,
        tailscaleOrigin: tailnet?.origin,
      });
    }
  }
  return allowedOrigins;
}
async function readJsonBody(req) {
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    throw Object.assign(new Error("JSON required"), { status: 415 });
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024)
      throw Object.assign(new Error("Request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw Object.assign(new Error("Invalid JSON"), { status: 400 });
  }
}
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
async function readWatches() {
  const saved = await json(join(root, "supervisor", "watches.json")).catch(() => null);
  return Array.isArray(saved?.watches) ? saved.watches : [];
}
const hostsDir = join(root, "native-hosts");
const PROJECT_BY_ID_TTL_MS = 750;
const PROJECT_BY_ID_MAX_ENTRIES = 64;
const projectByIdCache = new Map();

async function projectById(id) {
  if (!/^[a-f0-9]{24}(?:-analysis)?$/.test(id)) return null;
  const now = Date.now();
  const cached = projectByIdCache.get(id);
  if (cached && now - cached.at < PROJECT_BY_ID_TTL_MS) {
    try {
      if (!Number.isInteger(cached.value.pid) || cached.value.pid <= 0) {
        throw new Error("Invalid PID");
      }
      process.kill(cached.value.pid, 0);
      projectByIdCache.delete(id);
      projectByIdCache.set(id, cached);
      return cached.value;
    } catch {
      projectByIdCache.delete(id);
    }
  } else if (cached) {
    projectByIdCache.delete(id);
  }
  try {
    const directory = join(hostsDir, id);
    const host = await json(join(directory, "access.json"));
    if (!Number.isInteger(host.pid) || host.pid <= 0) return null;
    process.kill(host.pid, 0);
    const value = {
      id,
      pid: host.pid,
      cwd: await realpath(host.cwd),
      name: basename(host.cwd),
      instance: host.instance,
      terminalSocket: host.terminalSocket,
      bridgeSocket: host.bridgeSocket,
      directory,
      connected: true,
    };
    projectByIdCache.delete(id);
    projectByIdCache.set(id, { at: Date.now(), value });
    while (projectByIdCache.size > PROJECT_BY_ID_MAX_ENTRIES) {
      projectByIdCache.delete(projectByIdCache.keys().next().value);
    }
    return value;
  } catch {
    projectByIdCache.delete(id);
    return null;
  }
}
const PROJECTS_TTL_MS = 1500;
let projectsCache = null;
let projectsInFlight = null;
function invalidateWorkspaceState() {
  projectsCache = null;
  projectByIdCache.clear();
  invalidateWorkspaceIndex(root);
}
async function projectForRead(id) {
  if (!/^[a-f0-9]{24}(?:-analysis)?$/.test(id)) return null;
  return (
    (await projectById(id)) ||
    cachedWorkspaceEntry(root, id) ||
    (await workspaceIndex(install, root, await projects())).find((p) => p.id === id) ||
    null
  );
}
async function projects({ fresh = false } = {}) {
  const now = Date.now();
  if (fresh) {
    projectByIdCache.clear();
  } else if (projectsCache && now - projectsCache.at < PROJECTS_TTL_MS) {
    return projectsCache.value;
  }
  if (!fresh && projectsInFlight) return await projectsInFlight;
  const task = (async () => {
    const ids = await readdir(hostsDir).catch((e) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const live = (await Promise.all(ids.map(projectById)))
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name));
    await bridges.prune(new Set(live.map((h) => h.id))).catch(() => {});
    await Promise.all(live.map((h) => bridges.ensure(h).catch(() => {})));
    const companionReal = await realpath(companionDir).catch(() => null);
    const result = live.filter(
      (host) =>
        !host.id.endsWith("-analysis") &&
        (!companionReal || host.cwd !== companionReal),
    );
    projectsCache = { at: Date.now(), value: result };
    return result;
  })().finally(() => {
    if (projectsInFlight === task) projectsInFlight = null;
  });
  projectsInFlight = task;
  return await task;
}
// Actor panes render their own transcript. Keep only the Leader session metadata.
function actorSession({ entries, turn, ...state }) {
  return state;
}
// A pane acknowledges a transcript only after rendering it. Compare content rather
// than row counts so replacements, retries and changed tool results are detected.
const rowDigestObjects = new WeakMap();
const scopeRowDigests = new Map();
const MAX_DIGEST_SCOPES = 32;
const MAX_DIGEST_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_ROW_CHARS = 65536;
let totalDigestCacheBytes = 0;

function evictScopeDigests() {
  while (
    scopeRowDigests.size > MAX_DIGEST_SCOPES ||
    (totalDigestCacheBytes > MAX_DIGEST_CACHE_BYTES && scopeRowDigests.size > 1)
  ) {
    const oldestKey = scopeRowDigests.keys().next().value;
    const oldest = scopeRowDigests.get(oldestKey);
    scopeRowDigests.delete(oldestKey);
    totalDigestCacheBytes -= oldest?.bytes || 0;
  }
}

function conditionalTranscript(view, field, known, scope) {
  const digest = (value) =>
    createHash("sha256").update(JSON.stringify(value)).digest("base64url");
  const rows = view[field];
  let versions = null;
  if (Array.isArray(rows)) {
    const scopeKey = JSON.stringify([field, scope]);
    const prevScope = scopeRowDigests.get(scopeKey);
    const prevRows = prevScope?.rows || null;
    const nextRows = new Map();
    let nextBytes = 0;
    versions = rows.map((row, idx) => {
      if (row && typeof row === "object") {
        const cachedObj = rowDigestObjects.get(row);
        if (cachedObj) return cachedObj;
      }
      const serialized = JSON.stringify(row);
      const rowKey =
        row && typeof row === "object" && typeof row.id === "string" && row.id
          ? row.id
          : idx;
      const prev = prevRows?.get(rowKey);
      const hash =
        prev && prev.json === serialized
          ? prev.hash
          : createHash("sha256").update(serialized).digest("base64url");
      if (row && typeof row === "object") rowDigestObjects.set(row, hash);
      if (serialized.length <= MAX_CACHED_ROW_CHARS) {
        nextRows.set(rowKey, { json: serialized, hash });
        nextBytes += serialized.length * 2 + 64;
      }
      return hash;
    });
    if (prevScope) {
      totalDigestCacheBytes -= prevScope.bytes;
      scopeRowDigests.delete(scopeKey);
    }
    scopeRowDigests.set(scopeKey, { rows: nextRows, bytes: nextBytes });
    totalDigestCacheBytes += nextBytes;
    evictScopeDigests();
  }
  const version = digest([scope, versions]);
  view.transcriptVersion = version;
  if (known === version) delete view[field];
  else if (versions)
    view[field] = rows.map((row, i) => ({ ...row, rowVersion: versions[i] }));
  return view;
}
// Coalesce only overlapping observational reads, without retaining transcripts
// or sharing post-command readbacks. Both successes and failures leave the map.
const reading = new Map();
function readWhilePending(key, load) {
  if (!key) return load();
  if (!reading.has(key))
    reading.set(
      key,
      load().finally(() => reading.delete(key)),
    );
  return reading.get(key);
}
const allowed = new Set([
  "state",
  "actors",
  "actor.read",
  "actor.send",
  "prompt",
  "models",
  "commands",
  "model.set",
  "thinking.set",
  "catalog.command",
  "session.new", "session.fork", "session.fork.status", "session.fork.choices",
  "session.clearQueue", "queue.clear",
  "workflow.start", "workflow.action", "session.controls", "session.stats", "session.name",
  "tree.navigate", "tree.status", "tree.cancel",
  "terminal.command",
  "dialog.answer",
  "runtime",
  "turn.stop",
  "abort",
]);
let bundleManifest = null;
try {
  const sourceHash = await computeWebSourceHash(here);
  const existing = await json(join(here, "dist", "manifest.json")).catch(() => null);
  if (existing?.sourceHash === sourceHash) {
    bundleManifest = existing;
  } else {
    bundleManifest = await buildWebBundle({ webDir: here, outDir: join(here, "dist") }).catch(() => null);
  }
} catch {}

const files = new Map([
  ["/", "index.html"],
  ["/live.js", "live.js"],
  ["/resume.js", "resume.js"],
  ...[
    "diagrams.js",
    "diagram.html",
    "diagram-frame.js",
    "vendor/mermaid-12.4.1.min.js",
  ].map((x) => ["/" + x, x]),
  ["/appearance.js", "appearance.js"],
  ...[
    "artifact-drawer",
    "rollout-links",
    "file-links",
    "media-player",
    "media-compare",
    "image-compare",
    "diff-preview",
    "workspace",
    "companion",
    "entry",
    "api",
    "drafts",
    "clipboard",
    "session-files",
    "session-controls",
    "session-workflow",
    "tiles",
    "file-layout",
    "experiment-history",
    "stream-view",
    "pane-poll",
    "pane-dialog",
    "pane-styles",
    "composer-size",
    "runtime-graph",
    "worktree-tree",
    "feed-rows",
    "tool-activity",
    "watch-times",
    "research-events",
    "evidence",
    "feed-render",
    "feed-nav",
    "charts",
    "tabular",
    "research-cards",
    "quick-jump",
    "usage",
    "starter-cards",
    "status",
    "icons",
    "workspace-events",
    "sidebar",
    "ui",
    "experiment-views",
    "code-blocks",
    "code-highlight",
    "image-data",
    "image-dimensions",
    "frame-times",
  ].map((name) => ["/" + name + ".js", name + ".js"]),
  ["/preview.js", "preview.js"],
  ["/history.js", "history.js"],
  ["/models-panel.js", "models-panel.js"],
  ["/compaction-limits.js", "../.pi/lib/compaction-limits.mjs"],
  ["/attachments.js", "attachments.js"],
  ["/render.js", "render.js"],
  ["/commands.js", "commands.js"],
  ["/mention-picker.js", "mention-picker.js"],
]);
if (bundleManifest) {
  for (const name of bundleManifest.jsFiles || []) {
    files.set("/" + name, "dist/" + name);
  }
}
for (const asset of ["katex.mjs", "marked-cjk-friendly.mjs", "katex.min.css"]) {
  files.set("/vendor/" + asset, "vendor/" + asset);
}
files.set("/cjk-friendly.js", "vendor/marked-cjk-friendly.mjs");
for (const name of await readdir(join(here, "vendor/fonts"))) {
  if (/^KaTeX_[\w-]+\.woff2?$/.test(name))
    files.set("/vendor/fonts/" + name, "vendor/fonts/" + name);
}
const requireInstall = createRequire(join(install, "package.json"));
const vendors = new Map([
  ["/marked.js", requireInstall.resolve("marked")],
  [
    "/purify.js",
    requireInstall
      .resolve("dompurify")
      .replace(/purify\.cjs\.js$/, "purify.min.js"),
  ],
]);
// Snapshot the bundle once. Relative module, stylesheet and font references
// resolve inside the same content-addressed namespace.
const assets = new Map(),
  build = createHash("sha256");
for (const path of [...files.keys(), ...vendors.keys()].sort()) {
  const packed = path === "/vendor/mermaid-12.4.1.min.js";
  const bytes = await readFile(
    vendors.get(path) || join(here, files.get(path) + (packed ? ".gz" : "")),
  );
  build.update(path).update(bytes);
  assets.set(path, { bytes, packed });
}
// Keep source styles modular, but deliver one render-blocking sheet to the shell.
const styleSources = ["base.css", "material.css", "companion.css"];
const css = bundleManifest?.cssFile
  ? await readFile(join(here, "dist", bundleManifest.cssFile))
  : Buffer.from(
      (
        await Promise.all(
          styleSources.map((file) => readFile(join(here, file), "utf8")),
        )
      ).join("\n"),
    );
build.update("/workspace.css").update(css);
assets.set("/workspace.css", { bytes: css, packed: false });
const buildHash = build.digest("hex").slice(0, 20);
const prefix = "/assets/" + buildHash;
const indexEtag = `"${buildHash}"`;
let indexHtml = assets.get("/").bytes.toString();
if (bundleManifest) {
  const preloads = ["/entry.js", ...(bundleManifest.entryPreloads || [])]
    .map((p) => `<link rel="modulepreload" href="${p}" />`)
    .join("\n    ");
  indexHtml = indexHtml.replace(
    /([ \t]*)<link\s+rel="modulepreload"[^>]*>(?:\s*<link\s+rel="modulepreload"[^>]*>)*/,
    (_, indent) => indent + preloads,
  );
}
const index = indexHtml.replace(/(href|src)="\/(?!\/)/g, '$1="' + prefix + "/");

function stripWeakEtag(tag) {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
}

function etagMatches(header, etag) {
  if (!header || !etag) return false;
  const trimmed = String(header).trim();
  if (trimmed === "*") return true;
  const target = stripWeakEtag(etag);
  return trimmed.split(",").some((part) => stripWeakEtag(part) === target);
}

const server = http.createServer(async (req, res) => {
  const canGzip = acceptsGzip(req);
  const output = createJsonOutput(req, res);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  try {
    const ctx = resolveRequestContext({
      headers: req.headers,
      allowedOrigins: ensureAllowedOrigins(),
      tailscaleLogin: tailnet?.login,
    });
    const url = new URL(req.url, ctx.origin);
    let path = url.pathname;
    if (req.method === "GET" && path === "/") {
      res.setHeader("Cache-Control", "private, no-cache");
      res.setHeader("ETag", indexEtag);
      if (etagMatches(req.headers["if-none-match"], indexEtag)) {
        res.writeHead(304);
        return res.end();
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(index);
    }
    if (req.method === "GET" && assets.has(path)) {
      res.writeHead(307, { Location: prefix + path });
      return res.end();
    }
    if (req.method === "GET" && path.startsWith("/assets/")) {
      const name = path.slice(prefix.length);
      const asset = path.startsWith(prefix + "/") && assets.get(name);
      if (!asset || name === "/")
        return output(404, { error: "Frontend version updated; please refresh" });
      res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      res.setHeader("Vary", "Accept-Encoding");
      const willGzip =
        canGzip &&
        (asset.packed ||
          (asset.bytes.length > 2048 && /\.(js|mjs|css|html)$/.test(name)));
      const assetEtag = willGzip ? `W/"${buildHash}"` : `"${buildHash}"`;
      res.setHeader("ETag", assetEtag);
      if (etagMatches(req.headers["if-none-match"], assetEtag)) {
        res.writeHead(304);
        return res.end();
      }
      let bytes = asset.bytes;
      if (willGzip) {
        res.setHeader("Content-Encoding", "gzip");
        if (!asset.packed) bytes = await (asset.gzip ??= zip(bytes));
      } else if (asset.packed) bytes = await unzip(bytes);
      res.writeHead(200, {
        "Content-Type": name.endsWith(".html")
          ? "text/html; charset=utf-8"
          : name.endsWith(".css")
            ? "text/css; charset=utf-8"
            : name.endsWith(".woff2")
              ? "font/woff2"
              : name.endsWith(".woff")
                ? "font/woff"
                : "text/javascript; charset=utf-8",
      });
      return res.end(bytes);
    }
    let peerAuthorized = false;
    if (path.startsWith("/api/companion/peer/")) {
      if (req.headers.origin || req.headers["sec-fetch-site"]) {
        return output(403, { error: "Peer endpoint rejects browser origin headers" });
      }
      if (!verifyInboundPeerToken(companionDir, req.headers.authorization)) {
        return output(401, { error: "Unauthorized peer token" });
      }
      peerAuthorized = true;
      if (req.method === "POST" && path === "/api/companion/peer/project-access") {
        const { handleProjectPeer } = await import("../.pi/lib/project-access.mjs");
        return output(200, await handleProjectPeer(projectPaths, await readJsonBody(req)));
      }
      if (req.method === "GET" && path === "/api/companion/peer/info") {
        return output(200, readFederationStatus(companionDir));
      }
      if (req.method === "POST" && path === "/api/companion/peer/signal") {
        return output(200, await companion.handlePeerSignal(await readJsonBody(req)));
      }
      if (req.method === "GET" && path === "/api/companion/peer/vault-snapshot") {
        return output(200, companion.handleVaultSnapshot(url.searchParams.get("sinceCommit")));
      }
      if (req.method === "POST" && path === "/api/companion/peer/rpc") {
        return output(200, await companion.handlePeerRpc(await readJsonBody(req)));
      }
      if (req.method === "POST" && path === "/api/companion/peer/forward") {
        return output(200, await companion.handlePeerForward(await readJsonBody(req)));
      }
      if (req.method === "POST" && path === "/api/companion/peer/ui") {
        return output(200, await companion(await readJsonBody(req)));
      }
      if (path === "/api/companion/peer/host" && ["GET", "POST"].includes(req.method)) {
        path = "/api/companion/host";
      } else if (path.startsWith("/api/companion/peer/chat-proxy/")) {
        const tail = path.slice("/api/companion/peer/chat-proxy/".length);
        const canonical = await realpath(companionDir);
        const hubId = createHash("sha256").update(canonical).digest("hex").slice(0, 24);
        path = `/api/projects/${hubId}/${tail}`;
      } else {
        return output(404, { error: "Unknown peer endpoint" });
      }
    }

    let input = {};
    if (!peerAuthorized) {
      if (
        req.headers["sec-fetch-site"] === "cross-site" &&
        path.startsWith("/api/")
      )
        return output(403, { error: "Invalid request origin" });
      if (req.method === "POST" && req.headers.origin !== ctx.origin)
        return output(403, { error: "Invalid request origin" });
    }
    const secureCookie = ctx.origin.startsWith("https:");
    if (req.method === "POST" && path === "/api/local-session") {
      if (!ctx.isLocal)
        return output(403, { error: "Remote access requires token sign-in" });
      res.setHeader(
        "Set-Cookie",
        formatSessionCookie({
          cookieName: sessionCookieName,
          token: uiToken,
          secure: secureCookie,
        }),
      );
      return output(200, { ok: true, remote: false });
    }
    if (req.method === "POST" && path === "/api/login") {
      const body = await readJsonBody(req);
      if (!secretEquals(String(body.token || "").trim(), uiToken))
        return output(401, { error: "Invalid access token" });
      res.setHeader(
        "Set-Cookie",
        formatSessionCookie({
          cookieName: sessionCookieName,
          token: uiToken,
          secure: secureCookie,
        }),
      );
      return output(200, { ok: true, remote: !ctx.isLocal });
    }
    if (req.method === "POST" && path === "/api/logout") {
      res.setHeader(
        "Set-Cookie",
        formatSessionCookie({
          cookieName: sessionCookieName,
          token: uiToken,
          secure: secureCookie,
          clear: true,
        }),
      );
      return output(200, { ok: true });
    }
    if (!peerAuthorized && !isAuthenticated(req.headers.cookie, sessionCookieName, uiToken))
      return output(401, { error: "Sign in required" });
    if (!peerAuthorized && federatedCompanionHostId) {
      const fedChatMatch = /^\/api\/projects\/([a-f0-9]{24})\/(.+)$/.exec(path);
      if (fedChatMatch && fedChatMatch[1] === federatedCompanionHostId) {
        const fedSettings = readTwinSettings(companionDir);
        const { hubToken } = readPeerTokens(companionDir);
        if (isSpokeRole(fedSettings) && fedSettings.federation?.hub?.enabled && fedSettings.federation?.hub?.url && hubToken) {
          return await proxyPeerHttp({
            req,
            res,
            targetOrigin: fedSettings.federation.hub.url,
            targetPath: `/api/companion/peer/chat-proxy/${fedChatMatch[2]}`,
            search: url.search,
            token: hubToken,
          });
        }
      }
    }
    const allowFinder = !peerAuthorized && canRevealInFinder(ctx, req.headers, tailnet);
    if (req.method === "GET" && path === "/api/session-info") {
      return output(200, {
        ok: true,
        remote: !ctx.isLocal,
        localCapabilities: {
          folderPicker: ctx.isLocal && process.platform === "darwin",
          revealInFinder: allowFinder,
        },
        tailscaleOrigin: tailnet?.origin ?? null,
      });
    }
    const artifact =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/(image|upload|download)$/.exec(path);
    if (artifact) {
      const project =
        artifact[2] === "image" && req.method === "GET"
          ? await projectForRead(artifact[1])
          : await projectById(artifact[1]);
      if (!project) throw Error("Project is not connected");
      const args = url.searchParams;
      if (req.method === "GET" && artifact[2] === "download")
        return await download(project.cwd, args.get("path") || "", res);
      if (req.method === "GET" && artifact[2] === "image")
        return await projectImage(project.cwd, args.get("path") || "", res);
      if (req.method === "POST" && artifact[2] === "upload")
        return output(200, await upload(project.cwd, args.get("name"), req));
      return output(405, { error: "Method not allowed" });
    }
    const transfer = /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/session-(export|import)$/.exec(path);
    if (transfer && req.method === "POST") {
      const project = await projectById(transfer[1]);
      if (!project) throw Error("Project is not connected");
      const result = await sessionTransfer({action:transfer[2], req, res, query:url.searchParams, project, bridge:await bridges.ensure(project)});
      if (!res.headersSent) return output(200, result);
      return;
    }
    if (req.method === "POST") {
      input = await readJsonBody(req);
    }
    if (!peerAuthorized && path === "/api/project-access" && ["GET","POST"].includes(req.method)) {
      const { projectAccessReport, revokeProjectGrant } = await import("../.pi/lib/project-access-store.mjs");
      if (req.method === "POST" && (input.action !== "revoke" || typeof input.id !== "string" || !revokeProjectGrant(projectPaths, input.id)))
        return output(404, { error: "Unknown local project grant" });
      return output(200, { nodeId: readTwinSettings(companionDir).federation.nodeId, ...projectAccessReport(projectPaths) });
    }
    if (req.method === "POST" && path === "/api/companion")
      return output(200, await companion(input));
    if (path === "/api/companion/host" && ["POST", "GET"].includes(req.method)) {
      if (!peerAuthorized) {
        const fedSettings = readTwinSettings(companionDir);
        const { hubToken } = readPeerTokens(companionDir);
        if (isSpokeRole(fedSettings) && fedSettings.federation?.hub?.enabled && fedSettings.federation?.hub?.url && hubToken) {
          const remoteHost = await peerJsonRequest(fedSettings.federation.hub.url, "/api/companion/peer/host", {
            method: req.method,
            token: hubToken,
            body: req.method === "POST" ? input : undefined,
          });
          if (remoteHost?.id) federatedCompanionHostId = remoteHost.id;
          return output(200, { ...remoteHost, federatedViaHub: true });
        }
      }
      const twinApi = await import(
        pathToFileURL(join(install, ".pi/lib/companion-twin.mjs")).href
      );
      twinApi.ensureTwinFiles(companionDir);
      const canonical = await realpath(companionDir);
      const id = createHash("sha256").update(canonical).digest("hex").slice(0, 24);
      let host = await projectById(id);
      const reconnect = req.method === "POST" && input?.reconnect === true;
      if (!host && req.method === "POST" && !reconnect) {
        await runHostCommand(["runtime", "start", "--workspace", canonical]);
        invalidateWorkspaceState();
        host = await projectById(id);
      }
      if (!host || host.cwd !== canonical)
        return output(404, { error: "Companion Host is offline" });
      const bridge = await bridges.ensure(host);
      let connected = await bridge.waitConnected();
      if (req.method === "POST" && (reconnect ? input?.instance === host.instance : !connected)) {
        const reply = await residentRequest(host, "web.reconnect").catch(() => null);
        connected = reply?.accepted && reply.instance === host.instance
          ? await bridge.waitConnected()
          : false;
      }
      if (reconnect && !connected) {
        return output(503, { error: "Companion is still disconnected. Restart the Companion Host when it is idle." });
      }
      return output(200, {
        id,
        cwd: host.cwd,
        name: "Companion",
        companion: true,
        connected,
        instance: host.instance,
      });
    }
    if (req.method === "GET" && path === "/api/companion/plugin.zip") {
      const bytes = await buildDotsPlugin(install, root);
      res.writeHead(200, { "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="research-pi-companion.zip"' });
      return res.end(bytes);
    }
    if (req.method === "POST" && path === "/api/highlight")
      return output(200, await highlightCode(input));
    if (req.method === "POST" && path === "/api/highlight-batch")
      return output(200, await highlightCode.batch(input));
    if (req.method === "POST" && path === "/api/run-metrics")
      return output(200, await cloudSeries(input, here));
    if (req.method === "POST" && path === "/api/slurm-job")
      return output(200, await slurmJob(input.id));
    if (req.method === "POST" && path === "/api/choose-folder") {
      if (!ctx.isLocal)
        return output(403, { error: "This action is only available on the local Mac" });
      return output(200, await chooseFolder());
    }
    if (req.method === "POST" && path === "/api/dropped-folder") {
      if (!ctx.isLocal)
        return output(403, { error: "This action is only available on the local Mac" });
      return output(200, await droppedFolder(input.name));
    }
    if (req.method === "POST" && path === "/api/open") {
      if (!isAbsolute(input.cwd || "")) throw Error("Enter an absolute directory path");
      const cwd = await realpath(input.cwd);
      if (!(await stat(cwd)).isDirectory()) throw Error("Select a directory");
      // Explicit user action; the launcher reuses the owning Host under its startup lock.
      try {
        await runHostCommand(["runtime", "start", "--workspace", cwd]);
      } catch {
        throw Error("Failed to start Host; check the project's Host logs");
      }
      invalidateWorkspaceState();
      const found = (await projects({ fresh: true })).find((p) => p.cwd === cwd);
      if (!found) throw Error("Project Host is not ready yet");
      await bridges.ensure(found);
      return output(200, { id: found.id });
    }
    const analysisRoute = /^\/api\/projects\/([a-f0-9]{24})\/analysis$/.exec(path);
    if (analysisRoute && ["POST", "GET"].includes(req.method)) {
      const leader = await projectById(analysisRoute[1]);
      if (!leader) return output(404, { error: "Leader Host is offline" });
      const id = leader.id + "-analysis";
      let host = await projectById(id);
      const reconnect = req.method === "POST" && input.reconnect === true;
      if (!host && req.method === "POST" && !reconnect) {
        // The terminal launcher serializes startup and reuses a concurrent launch.
        await runHostCommand(["runtime", "start", "--analysis", "--workspace", leader.cwd]);
        invalidateWorkspaceState();
        host = await projectById(id);
      }
      if (!host || host.cwd !== leader.cwd) return output(404, { error: "Analysis Host is offline" });
      const bridge = await bridges.ensure(host);
      // An access record and a listening socket do not establish that the
      // Analysis extension has actually connected to this Hub.
      let connected = await bridge.waitConnected();
      if (req.method === "POST" && (reconnect ? input.instance === host.instance : !connected)) {
        const reply = await residentRequest(host, "web.reconnect").catch(() => null);
        connected = reply?.accepted && reply.instance === host.instance
          ? await bridge.waitConnected()
          : false;
      }
      if (reconnect && !connected) {
        return output(503, { error: "Analysis is still disconnected. When it is idle, run pi runtime restart --analysis --background in this worktree." });
      }
      return output(200, { id, worktreeId: leader.id, cwd: host.cwd, name: host.name, connected, instance: host.instance });
    }
    const lifecycleRoute = /^\/api\/projects\/([a-f0-9]{24})\/(stop|restart)$/.exec(
      path,
    );
    if (lifecycleRoute && req.method === "POST") {
      const project = await projectById(lifecycleRoute[1]);
      if (!project) return output(404, { error: "Project is not running" });
      if (lifecycleRoute[2] === "stop") {
        projectByIdCache.delete(project.id);
        await stopNativeRuntime(project);
        await bridges.dispose(project.id);
        invalidateWorkspaceState();
        return output(200, { ok: true, id: project.id });
      }
      projectByIdCache.delete(project.id);
      try {
        await runHostCommand(["restart", "--workspace", project.cwd, "--background", "--no-web"]);
      } catch {
        projectByIdCache.delete(project.id);
        throw Error("Failed to restart Host; check the project's Host logs");
      }
      invalidateWorkspaceState();
      const restarted = await projectById(project.id);
      if (!restarted || restarted.instance === project.instance)
        throw Error("Host restart did not produce a new instance");
      await bridges.ensure(restarted);
      return output(200, {
        ok: true,
        id: project.id,
        instance: restarted.instance,
      });
    }
    const mailboxDismissRoute =
      /^\/api\/worktrees\/([a-f0-9]{24}(?:-analysis)?)\/mailbox\/dismiss$/.exec(
        path,
      );
    if (mailboxDismissRoute) {
      if (req.method !== "POST")
        return output(405, { error: "Method not allowed" });
      const treeId = mailboxDismissRoute[1];
      const tree = await projectForRead(treeId);
      if (!tree) return output(404, { error: "Worktree not found" });
      const runtimeApi = await import(
        pathToFileURL(join(install, ".pi/lib/research-runtime.mjs"))
      );
      const scope = await runtimeApi.resolveResearchRuntime(tree.cwd, {
        runtimeRoot: join(root, "runtime/projects"),
      });
      const clearAll = input.clearAll === true;
      const clearPassiveOnly = input.clearPassiveOnly === true;
      const includeTurnQueue = input.includeTurnQueue === true;
      const rawIds = Array.isArray(input.messageIds)
        ? input.messageIds
            .filter((id) => typeof id === "string" && id.trim())
            .map((id) => id.trim())
            .slice(0, 200)
        : [];
      let dismissedIds = [];
      let snapshot;
      if (clearAll) {
        const res = await runtimeApi.clearRuntimeMailbox(scope, {
          includeAllAsks: true,
          reason: "dismissed_by_user",
        });
        dismissedIds = Array.isArray(res?.dismissedIds) ? res.dismissedIds : [];
        snapshot = await runtimeApi.readRuntimeSnapshot(scope);
      } else if (clearPassiveOnly) {
        const reconciled = await runtimeApi.reconcileStaleRuntimeMailbox(
          scope,
          await runtimeApi.readRuntimeSnapshot(scope),
          { to: "research-leader" },
        );
        const baseSnapshot =
          reconciled?.snapshot || (await runtimeApi.readRuntimeSnapshot(scope));
        const passiveIds = (baseSnapshot?.messages ?? [])
          .filter(
            (m) =>
              m?.id &&
              (m.status === "queued" || m.status === "delivered") &&
              m.to === "research-leader" &&
              ((m.type === "notify" && m.metadata?.kind !== "analysis_handoff") ||
                m.type === "reply"),
          )
          .map((m) => m.id);
        if (passiveIds.length) {
          const res = await runtimeApi.dismissRuntimeMailboxMessages(
            scope,
            passiveIds,
            {
              snapshot: baseSnapshot,
              to: "research-leader",
              reason: "dismissed_by_user",
            },
          );
          snapshot =
            res?.snapshot || (await runtimeApi.readRuntimeSnapshot(scope));
          dismissedIds = Array.isArray(res?.dismissedIds) ? res.dismissedIds : [];
        } else {
          snapshot = baseSnapshot;
        }
      } else if (rawIds.length) {
        const res = await runtimeApi.dismissRuntimeMailboxMessages(
          scope,
          rawIds,
          { to: "research-leader", reason: "dismissed_by_user" },
        );
        snapshot =
          res?.snapshot || (await runtimeApi.readRuntimeSnapshot(scope));
        dismissedIds = Array.isArray(res?.dismissedIds)
          ? res.dismissedIds
          : [];
      } else {
        snapshot = await runtimeApi.readRuntimeSnapshot(scope);
      }

      let turnQueueCleared = false;
      if (includeTurnQueue) {
        const liveHost = await projectById(treeId);
        if (liveHost) {
          try {
            const bridge = await bridges.ensure(liveHost);
            await bridge.clearQueue(
              typeof input.sessionId === "string" && input.sessionId
                ? input.sessionId
                : undefined,
            );
            turnQueueCleared = true;
          } catch {
            // Best-effort when host is offline, reconnecting, or not yet restarted.
          }
        }
      }

      const mailbox = runtimeMailboxState(snapshot, runtimeApi);
      return output(200, {
        ok: true,
        dismissedIds,
        turnQueueCleared,
        ...mailbox,
      });
    }
    const runtimeRoute =
      /^\/api\/worktrees\/([a-f0-9]{24}(?:-analysis)?)\/(runtime|timeline|board|experiments|topology|memory-entry|watch-job)$/.exec(
        path,
      );
    if (req.method === "GET" && runtimeRoute) {
      const treeId = runtimeRoute[1];
      const tree = await projectForRead(treeId);
      if (!tree) return output(404, { error: "Worktree not found" });
      const runtimeApi = await import(
        pathToFileURL(join(install, ".pi/lib/research-runtime.mjs"))
      );
      const scope = await runtimeApi.resolveResearchRuntime(tree.cwd, {
        runtimeRoot: join(root, "runtime/projects"),
      });
      const query = url.searchParams;
      if (runtimeRoute[2] === "watch-job") {
        const watches = await readWatches();
        return output(
          200,
          watches
            .filter(
              (w) =>
                w.kind === "slurm" &&
                String(w.jobId) === query.get("id") &&
                (w.workspaceKey
                  ? w.workspaceKey === scope.workspaceKey
                  : w.cwd === tree.cwd),
            )
            .map((w) => ({
              status: w.lastError ? "probe failed" : w.slurmState || w.status,
              updatedAt: w.updatedAt,
            }))
            .at(-1) || null,
        );
      }
      if (runtimeRoute[2] === "memory-entry") {
        const m = /^P:([^/]+)(?:\/B:([^/]+))?\/S:([^/]+)\/E:([^/]+)$/.exec(
          query.get("ref") || "",
        );
        if (
          !m ||
          m[1] !== scope.projectKey ||
          (m[2] || null) !== (scope.branchId || null)
        )
          return output(404, { error: "Evidence is outside the current research branch" });
        const { readResearchMemory } = await import(
          pathToFileURL(join(install, ".pi/lib/research-memory-service.mjs"))
        );
        const { result } = await readResearchMemory(tree.cwd, {
          projectKey: m[1],
          branchId: m[2] || null,
          sessionId: m[3],
          entryId: m[4],
          radius: 0,
          maxChars: 12000,
        });
        if (!result) return output(404, { error: "Memory record not found" });
        return output(
          200,
          result.entries.map((e) => ({
            kind: e.kind,
            text: e.text || "Entry exceeds preview length",
          })),
        );
      }
      const snapshot = await runtimeApi.readRuntimeSnapshot(scope);
      if (runtimeRoute[2] === "experiments") {
        const { readRecentExperiments } = await import(
          pathToFileURL(join(install, ".pi/lib/project-view.mjs"))
        );
        const local = scope.branchId
          ? []
          : await readRecentExperiments(
              join(tree.cwd, ".pi/research/experiments.jsonl"),
              Infinity,
            );
        return output(200, experimentHistory(snapshot, scope, local, tree.cwd));
      }
      if (runtimeRoute[2] === "topology")
        return output(
          200,
          actorNetwork(snapshot, scope.workspaceKey, runtimeApi),
        );
      if (runtimeRoute[2] === "board")
        return output(
          200,
          actorDelegationBoard(
            snapshot,
            scope.workspaceKey,
            runtimeApi,
            await readRuntimeActionHistory(scope),
          ),
        );
      if (runtimeRoute[2] === "timeline")
        return output(
          200,
          actorTimeline(
            snapshot,
            scope.workspaceKey,
            runtimeApi,
            await readRuntimeActionHistory(scope),
          ),
        );
      const rows = runtimeRows(snapshot, scope.workspaceKey, runtimeApi);
      if (!query.has("watches") && !query.has("mailbox")) return output(200, rows);
      const mailbox = runtimeMailboxState(snapshot, runtimeApi);
      return output(200, {
        rows,
        watches: activeWatches(await readWatches(), scope, tree.cwd, snapshot),
        ...mailbox,
      });
    }
    if (req.method === "GET" && path === "/api/worktree-status") {
      return output(200, Object.fromEntries(bridges.statuses(sidebarLeaderStatus)));
    }
    if (req.method === "GET" && path === "/api/worktrees")
      return output(200, await workspaceIndex(install, root, await projects()));
    if (req.method === "GET" && path === "/api/projects")
      return output(
        200,
        (await projects()).map(({ id, name, cwd, instance }) => ({
          id,
          name,
          cwd,
          connected: true,
          instance,
        })),
      );
    const sessionRoute =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/(sessions|resume)$/.exec(path);
    if (sessionRoute) {
      const project = await projectById(sessionRoute[1]);
      if (!project) throw Error("Project is not connected");
      const directory = join(root, "sessions");
      if (req.method === "GET" && sessionRoute[2] === "sessions")
        return output(200, await listSessions(directory, project.cwd));
      if (req.method === "POST" && sessionRoute[2] === "sessions") {
        if (typeof input?.query !== "string") throw Error("Expected a session search query");
        return output(200, await listSessions(directory, project.cwd, false, input.query));
      }
      if (req.method === "POST" && sessionRoute[2] === "resume") {
        if (input.instance !== project.instance)
          throw Error("Worktree Host changed");
        const bridge = await bridges.ensure(project);
        const checkOtherOwners = async (target) => {
          const base = join(root, "native-hosts");
          const isAnalysis = project.id.endsWith("-analysis");
          const dirs = await readdir(base).catch(() => []);
          await Promise.all(
            dirs.map(async (dir) => {
              if (dir.endsWith("-analysis") !== isAnalysis) return;
              const rec = await json(join(base, dir, "access.json")).catch(
                () => null,
              );
              if (
                !rec ||
                rec.instance === project.instance ||
                (await realpath(rec.cwd).catch(() => null)) !== project.cwd
              )
                return;
              try {
                process.kill(rec.pid, 0);
              } catch {
                return;
              }
              const reply = await residentRequest(rec).catch(() => null);
              if (reply?.state?.sessionId === target)
                throw Error("Session is currently open in another Host");
            }),
          );
        };
        return output(
          200,
          await resumeSession({
            directory,
            project,
            bridge,
            target: input.target,
            owner: input.sessionId,
            Terminal: requireInstall("@xterm/headless").Terminal,
            checkOtherOwners,
          }),
        );
      }
    }
    const mediaBlobRoute =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/media-blob\/([a-f0-9]{64})$/.exec(
        path,
      );
    if (mediaBlobRoute && req.method === "GET") {
      const p = await projectById(mediaBlobRoute[1]);
      if (!p) return output(404, { error: "Project not found" });
      const buffer = await readImageBlob(
        resolveMediaBlobsDir(join(root, "sessions")),
        mediaBlobRoute[2],
      );
      if (!buffer) return output(404, { error: "Media blob not found" });
      const mime = imageType(buffer);
      if (!mime) return output(415, { error: "Unsupported image" });
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": buffer.length,
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(buffer);
      return;
    }
    const transcriptDir = url.searchParams.get("source") === "pi-actor" ? join(root,"subagents","pi-sessions") : join(root,"sessions");
    const artifactRoute =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/(session-artifacts|session-image)$/.exec(
        path,
      );
    if (artifactRoute && req.method === "GET") {
      const p = await projectById(artifactRoute[1]);
      if (!p) throw Error("Project is not connected");
      const params = url.searchParams;
      if (artifactRoute[2] === "session-image")
        return await sessionArtifacts(transcriptDir, p, params, res);
      return output(
        200,
        await sessionArtifacts(transcriptDir, p, params),
      );
    }
    const historyRoute =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/(history|usage)$/.exec(path);
    if (historyRoute && req.method === "GET") {
      const p = await projectById(historyRoute[1]);
      if (!p) throw Error("Project is not connected");
      const id = url.searchParams.get("session");
      if (historyRoute[2] === "history" && url.searchParams.has("before")) {
        return output(200, await loadFeedPage({
          sessionDir: join(root, "sessions"), sessionId: id, cwd: p.cwd,
          before: url.searchParams.get("before"),
        }));
      }
      return output(
        200,
        await loadSessionHistory({
          sessionDir: historyRoute[2] === "usage" ? transcriptDir : join(root,"sessions"),
          sessionId: id,
          usageOnly: historyRoute[2] === "usage",
          leaf: url.searchParams.get("leaf"),
          cwd: p.cwd,
        }),
      );
    }
    const roleRoute = /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/roles$/.exec(path);
    if (roleRoute && req.method === "GET") {
      const p = await projectById(roleRoute[1]);
      if (!p) throw Error("Project is not connected");
      return output(
        200,
        await roleSettings(
          install,
          p.cwd,
          url.searchParams.get("backend"),
          root,
        ),
      );
    }
    const frameRoute = /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/frame-times$/.exec(
      path,
    );
    if (frameRoute && req.method === "GET") {
      const p = await projectForRead(frameRoute[1]);
      if (!p) throw Error("Project is not connected");
      return output(
        200,
        await frameTimes(
          p.cwd,
          url.searchParams.get("path") || "",
          here,
        ),
      );
    }
    const mediaRoute = /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/media$/.exec(path);
    if (mediaRoute && ["GET", "HEAD"].includes(req.method)) {
      const project = await projectForRead(mediaRoute[1]);
      if (!project) throw Error("Project is not connected");
      return await projectMedia(
        project.cwd,
        url.searchParams.get("path") || "",
        req,
        res,
      );
    }
    const revealRoute =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/reveal$/.exec(path);
    if (revealRoute) {
      if (req.method !== "POST") return output(405, { error: "Method not allowed" });
      if (!allowFinder)
        return output(403, { error: "Reveal in Finder is only available on the Mac running this Web Hub" });
      const project = await projectForRead(revealRoute[1]);
      if (!project) return output(404, { error: "Worktree not found" });
      return output(200, await revealInFinder(project.cwd, input.path));
    }
    const documentRoute =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/document\/(.+)$/.exec(path);
    if (documentRoute && ["GET", "HEAD"].includes(req.method)) {
      const project = await projectForRead(documentRoute[1]);
      if (!project) return output(404, { error: "Worktree not found" });
      let resource;
      try {
        resource = decodeURIComponent(documentRoute[2]);
      } catch {
        throw Error("Invalid document path");
      }
      return await projectDocument(
        project.cwd,
        resource,
        req,
        res,
        ctx.origin + "/api/projects/" + documentRoute[1] + "/document/",
      );
    }
    const fileTreeRoute =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/file-tree$/.exec(path);
    if (fileTreeRoute) {
      if (req.method !== "GET") return output(405, { error: "Method not allowed" });
      const project = await projectForRead(fileTreeRoute[1]);
      if (!project) return output(404, { error: "Worktree not found" });
      return output(
        200,
        await listWorktreeFiles(
          project.cwd,
          url.searchParams.get("dir") || "",
        ),
      );
    }
    const fileSearchRoute =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/file-search$/.exec(path);
    if (fileSearchRoute) {
      if (req.method !== "GET") return output(405, { error: "Method not allowed" });
      const project = await projectForRead(fileSearchRoute[1]);
      if (!project) return output(404, { error: "Worktree not found" });
      const kind = url.searchParams.get("kind") || "";
      const rawLimit = url.searchParams.get("limit");
      const parsedLimit =
        rawLimit !== null && rawLimit !== "" ? Number(rawLimit) : undefined;
      const limit =
        parsedLimit !== undefined && Number.isFinite(parsedLimit)
          ? Math.max(1, Math.min(Math.trunc(parsedLimit), 100))
          : undefined;
      return output(
        200,
        await searchWorktreeFiles(
          project.cwd,
          url.searchParams.get("q") || "",
          limit,
          { kind },
        ),
      );
    }
    const changesRoute =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/changes$/.exec(path);
    if (changesRoute) {
      if (req.method !== "GET") return output(405, { error: "Method not allowed" });
      const project = await projectForRead(changesRoute[1]);
      if (!project) return output(404, { error: "Worktree not found" });
      return output(200, await summarizeWorktreeChanges(project.cwd));
    }
    const resolveFilesRoute =
      /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/files\/resolve$/.exec(path);
    if (resolveFilesRoute) {
      if (req.method !== "POST") return output(405, { error: "Method not allowed" });
      const p = await projectForRead(resolveFilesRoute[1]);
      if (!p) throw Error("Project is not connected");
      return output(200, await resolveProjectFiles(p.cwd, input.items));
    }
    const fileRoute = /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/file$/.exec(path);
    if (fileRoute && ["GET", "HEAD"].includes(req.method)) {
      const query = url.searchParams;
      if (req.method === "HEAD" && query.get("inline") !== "1")
        return output(405, { error: "Method not allowed" });
      const p = await projectForRead(fileRoute[1]);
      if (!p) throw Error("Project is not connected");
      return await projectFile(p.cwd, query, res, req);
    }
    const events = /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/events$/.exec(path);
    if (events && req.method === "GET") {
      const project = await projectById(events[1]);
      // A worktree switch can close the EventSource while host discovery awaits I/O.
      if (res.destroyed || res.writableEnded) return;
      if (!project) throw Error("Project is not connected");
      const bridge = await bridges.ensure(project);
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        Connection: "keep-alive",
      });
      const SSE_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
      const SSE_HEARTBEAT_MS = 25_000;
      let closed = false;
      let heartbeat = null;
      let unsubscribeBridge = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        unsubscribeBridge?.();
        unsubscribeBridge = null;
      };
      const writeSse = (chunk) => {
        if (closed || res.destroyed || res.writableEnded) {
          cleanup();
          return false;
        }
        if (res.writableLength > SSE_MAX_BUFFERED_BYTES) {
          cleanup();
          res.destroy();
          return false;
        }
        try {
          res.write(chunk);
          return true;
        } catch {
          cleanup();
          res.destroy();
          return false;
        }
      };
      if (
        !writeSse(
          "event: connection\ndata: " +
            JSON.stringify(!!bridge.state?.ready) +
            "\n\n",
        )
      )
        return;
      const previewText = createTextPreview();
      unsubscribeBridge = bridge.subscribe((event) => {
        if (closed || res.destroyed || res.writableEnded) {
          cleanup();
          return;
        }
        try {
          if (!event) return;
          if (event.type === "status" && event.key === "tokenSpeed") {
            writeSse(
              "event: speed\ndata: " + JSON.stringify(event.value ?? "") + "\n\n",
            );
            return;
          }
          const ended =
            event.type === "agent_event" && event.event?.type === "message_end"
              ? event.event.message
              : null;
          if (
            event.type === "agent_event" &&
            ["tool_execution_start", "tool_execution_end"].includes(
              event.event?.type,
            )
          ) {
            const t = event.event;
            if (
              !writeSse(
                "event: tool\ndata: " +
                  JSON.stringify({
                    id: t.toolCallId,
                    tool: t.toolName,
                    args: toolArgs(t.args, t.toolName || t.name || t.tool),
                    phase:
                      t.type === "tool_execution_start"
                        ? "running"
                        : t.isError
                          ? "failed"
                          : "completed",
                    at: Date.now(),
                  }) +
                  "\n\n",
              )
            )
              return;
          }
          if (ended?.role === "assistant" && ended.stopReason === "error") {
            if (
              !writeSse(
                "event: model-error\ndata: " +
                  JSON.stringify(ended.errorMessage || "Model request failed") +
                  "\n\n",
              )
            )
              return;
          }
          if (event.type === "notice") {
            if (
              !writeSse(
                "event: notice\ndata: " +
                  JSON.stringify({
                    message: String(event.message || ""),
                    kind: event.kind || "info",
                  }) +
                  "\n\n",
              )
            )
              return;
          }
          const delta = event.type === "agent_event" && previewText(event.event);
          if (delta) {
            writeSse(
              "event: delta\ndata: " +
                JSON.stringify(
                  url.searchParams.get("stream") === "message"
                    ? { text: delta, timestamp: event.event.message?.timestamp }
                    : delta,
                ) +
                "\n\n",
            );
          } else if (event.type === "state" && event.state) {
            writeSse(
              "event: changed\ndata: " +
                JSON.stringify(actorSession(event.state)) +
                "\n\n",
            );
          } else if (["dialog", "dialog_closed"].includes(event.type)) {
            writeSse("event: changed\ndata: {}\n\n");
          }
        } catch {
          cleanup();
          res.destroy();
        }
      });
      heartbeat = setInterval(() => {
        writeSse(": keepalive\n\n");
      }, SSE_HEARTBEAT_MS);
      heartbeat.unref?.();
      res.once("close", cleanup);
      res.once("error", cleanup);
      return;
    }
    const match = /^\/api\/projects\/([a-f0-9]{24}(?:-analysis)?)\/command$/.exec(path);
    if (!match || req.method !== "POST")
      return output(404, { error: "Endpoint not found" });
    const project = await projectById(match[1]);
    if (!project) throw Error("Project is not connected");
    if (!allowed.has(input.method) || input.instance !== project.instance)
      throw Error("Project connection changed, please refresh");
    if (
      input.method === "terminal.command" &&
      !/^\/[a-z][\w-]*(?: [^\r\n\x00-\x1f]*)?$/i.test(
        input.params?.command || "",
      )
    )
      throw Error("Enter a single-line Pi command");
    const bridge = await bridges.ensure(project);
    if (input.method === "state") {
      const key = input.params?.sharedRead
        ? JSON.stringify([project.id, project.instance, "state"])
        : null;
      const result = await readWhilePending(key, () => bridge.getState());
      if (res.destroyed) return;
      const data = { ok: true, result };
      if (!data.result) return output(200, data);
      if (input.params?.view === "actor")
        return output(200, { ...data, result: actorSession(data.result) });
      data.result = {
        ...result,
        acpActivity: await acpActivity(root, project.cwd, result),
        canPageBack: result.entries?.length >= WEB_FEED_WINDOW && !!result.entries[0]?.parentId,
        entries: result.entries?.map(entry => {
          const message = displayMessage(entry.message);
          return message === entry.message ? entry : { ...entry, message };
        }),
        stopTarget: result.idle === false || result.turn?.streaming || result.turn?.retrying || result.turn?.compacting
          ? { actorId:"leader" } : null,
      };
      if (typeof input.params?.knownTranscript === "string") {
        const nextResult = conditionalTranscript(
          { ...data.result },
          "entries",
          input.params.knownTranscript,
          data.result.sessionId,
        );
        return output(200, { ...data, result: nextResult });
      }
      return output(200, data);
    }
    const sidebar =
      input.method === "actors" && input.params?.view === "sidebar";
    if (sidebar) delete input.params.view;
    const known =
      input.method === "actor.read" ? input.params?.knownTranscript : undefined;
    if (typeof known === "string") delete input.params.knownTranscript;
    const shared = input.method === "actor.read" && input.params?.sharedRead;
    if (input.method === "actor.read" && input.params)
      delete input.params.sharedRead;
    const key = shared
      ? JSON.stringify([
          project.id,
          project.instance,
          input.sessionId,
          input.method,
          input.params,
        ])
      : null;
    const result = await readWhilePending(key, async () => {
      if (input.method === "session.clearQueue" || input.method === "queue.clear") {
        return await bridge.clearQueue(input.sessionId);
      }
      try {
        return await bridge.command(input);
      } catch (error) {
        if (input.method === "actor.read" && error.message === "No subagent is registered in this workspace") {
          const watch = await branchWatch(bridge);
          if (!watch) throw error;
          const view = await watch.read(input.params?.actorId);
          const { actor, job, messages, queue } = view;
          return { actor, job, messages, queue, rows: subagentWatchTranscript(view), readOnly: true };
        }
        if (input.method === "turn.stop" && error.message === "Unsupported Web operation") {
          if (input.params?.actorId === "leader") return bridge.command({...input, method:"abort"});
          throw Error("Restart this worktree’s Host to enable stopping individual subagents");
        }
        // Old Hosts reject catalog.command before dispatch. Reuse their
        // existing slash-command transport with the original session guard.
        if (input.method !== "catalog.command" || error.message !== "Unsupported Web operation" ||
            !/^\/runtime(?: [^\r\n\x00-\x1f]*)?$/.test(input.params?.command || "")) throw error;
        return await bridge.command({ ...input, method: "terminal.command" });
      }
    });
    if (res.destroyed) return;
    const data = { ok: true, result };
    if (input.method === "runtime" && input.params?.view === "dock" && result) {
      const { leader, project, counts } = result;
      return output(200, { ok: true, result: {
        policy: leader.inheritancePolicy, attached: leader.isCurrentSessionAttached,
        owner: leader.sessionSuffix, freshness: project.freshness,
        active: counts.active, waiting: counts.waiting, unknown: counts.unknown, open: counts.openMessages,
      } });
    }
    if (sidebar && !data.result.length) {
      const watch = await branchWatch(bridge);
      if (watch) data.result = await watch.list();
    }
    if (sidebar && data.ok)
      data.result = data.result.map(({ id, label, role, action, needsUser }) => ({
        id,
        label,
        role,
        status: needsUser && !["cancelling","cancelled"].includes(action?.status) ? "user" : action?.status,
        updatedAt: action?.updatedAt,
      }));
    if (input.method === "actor.read" && data.ok && data.result) {
      const view = preserveActorMarkdown(data.result);
      view.needsUser = view.messages?.some(m => m.from === view.actor.id && m.to === "user" &&
        m.type === "ask" && ["queued", "delivered"].includes(m.status)) ?? false;
      if (typeof known !== "string") data.result = view;
      else {
        const { id, label, role, model, thinking, backend, provider } = view.actor;
        const {
          status,
          error,
          contextUsage,
          model: jobModel,
          thinking: jobThinking,
        } = view.job;
        const eventMetadata = actorEventMetadata(view);
        data.result = conditionalTranscript(
          {
            actor: { id, label, role, model, thinking, backend: backend || provider },
            needsUser: view.needsUser,
            readOnly: view.readOnly,
            deliveryModes: view.deliveryModes,
            visionAttachments: view.visionAttachments,
            queue: view.queue,
            stopTarget: !view.readOnly && view.actor.action?.id && view.actor.action.externalId === view.job.id && ["starting","running","input_required"].includes(status)
              ? {actorId:id, jobId:view.job.id, actionId:view.actor.action.id} : null,
            job: {
              status,
              error,
              contextUsage,
              usage: view.job.usage || view.job.result?.usage,
              nativeSessionId: view.actor.action?.metadata?.backend === "pi" ? view.job.backendSessionId : null,
              model: jobModel,
              thinking: jobThinking,
            },
            rows: view.rows.map(source => {
              const {args, result, ...row} = source;
              return {
                ...row,
                phase:
                  row.phase === "running" &&
                  ["completed", "failed", "cancelled"].includes(status)
                    ? "unconfirmed"
                    : row.phase,
                ...eventMetadata(source),
                ...researchReceipt(row.tool, result?.details ?? (row.tool === "watch_run" ? result : null)),
                recordId: row.tool === "record_experiment" ? result?.details?.id : undefined,
                args: toolArgs(args, row.tool),
                hits: memoryHits(result?.details, row.text, row.tool),
                command:
                  typeof args?.command === "string" ? args.command : undefined,
                exitCode: result?.exitCode,
                durationMs: result?.durationMs,
                diff: result?.details?.diff,
                output: actorToolOutput(result),
              };
            }),
          },
          "rows",
          known,
          [id, view.job.id, status === "failed" ? error : null],
        );
      }
    }
    return output(200, data);
  } catch (e) {
    if (!res.headersSent) return output(e.status || 400, { error: e.message });
    else res.destroy();
  }
});

let tailnetServe = null;
let closing = false;
let federatedCompanionHostId = null;

async function shutdown(signalName) {
  if (closing) return;
  closing = true;
  // Release Serve and stop accepting requests before waiting for Host bridges.
  // The CLI can force the Hub to exit after five seconds.
  const serveClosed = tailnetServe?.stop();
  const serverClosed = new Promise((resolveClose) => server.close(resolveClose));
  server.closeAllConnections?.();
  await Promise.allSettled([serveClosed, serverClosed, companion.stopScheduler?.(), bridges.closeAll()]);
  await removeUiStateIfOwned(root, process.pid);
  if (signalName) process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await new Promise((resolveListen, rejectListen) => {
  server.once("error", rejectListen);
  server.listen(serverConfig.port, "127.0.0.1", () => {
    const port = server.address().port;
    allowedOrigins = buildAllowedOrigins({
      port,
      tailscaleOrigin: tailnet?.origin,
    });
    resolveListen();
  });
});
const actualPort = server.address().port;
const localOrigin = "http://127.0.0.1:" + actualPort;
if (tailnet && tailscaleLib) {
  tailnetServe = tailscaleLib.startWebTailnet({
    httpsPort: tailnet.httpsPort,
    localPort: actualPort,
    onError: (err) => {
      console.error("Tailscale Serve error:", err.message);
      void shutdown();
      process.exitCode = 1;
    },
  });
  await tailnetServe.ready;
}
await writeUiState(root, {
  pid: process.pid,
  port: actualPort,
  localUrl: localOrigin,
  tailscaleUrl: tailnet?.origin ?? null,
  tailscaleHttpsPort: tailnet?.httpsPort ?? null,
  tailscaleLogin: tailnet?.login ?? null,
  startedAt: new Date().toISOString(),
  mode: tailnet ? "tailscale" : "local",
});
console.log(localOrigin);
if (tailnet) console.log(tailnet.origin + "/#token=" + uiToken);
if (process.env.RESEARCH_PI_DISABLE_AUTO_TWIN !== "1" && !process.env.NODE_TEST_CONTEXT) {
  companion.startScheduler?.();
}
void projects().catch(() => {});
}

const isMainModule =
  Boolean(process.argv[1]) &&
  (await realpath(process.argv[1]).catch(() => resolve(process.argv[1]))) ===
    (await realpath(fileURLToPath(import.meta.url)).catch(() => fileURLToPath(import.meta.url)));

if (isMainModule) {
  await startServer();
}
