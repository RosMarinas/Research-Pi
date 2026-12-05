import { createShikiService } from "./highlight-server.mjs";
import { frameTimes } from "./frame-index.mjs";
import { sessionArtifacts } from "./session-artifacts.mjs";
import { projectMedia } from "./media-server.mjs";
import { cloudSeries, slurmJob } from "./research-data.mjs";
import { actorEventMetadata } from "./research-events.js";
import { toolArgs, memoryHits, researchReceipt } from "./tool-activity.js";
import { listSessions, resumeSession } from "./resume.mjs";
import { residentRequest } from "../.pi/lib/web-terminal.mjs";
import { chooseFolder, droppedFolder } from "./folder-picker.mjs";
import {
  actorNetwork,
  actorTimeline,
  runtimeRows,
  experimentHistory,
} from "./runtime-panel.mjs";
import { workspaceIndex } from "./worktrees.mjs";
import { listWorktreeFiles } from "./worktree-files.mjs";
import { loadSessionHistory } from "./history-server.mjs";
import { roleSettings } from "./role-settings.mjs";
import { createRequire } from "node:module";
import {
  projectFile,
  projectDocument,
  resolveProjectFiles,
  revealInFinder,
} from "./preview-server.mjs";
import http from "node:http";
import { gzip, gunzip } from "node:zlib";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, basename, join, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { projectImage, upload, download } from "./files.mjs";
import { preserveActorMarkdown } from "./actor-markdown.mjs";
import {
  buildAllowedOrigins,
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
const here = dirname(fileURLToPath(import.meta.url));
const install = await resolveInstallRoot(here);
const root = join(install, ".pi");
const highlightCode = createShikiService(install);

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
const cookieName = (value) =>
  "rpi_web_" + createHash("sha256").update(value).digest("hex").slice(0, 16);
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
    chooseAvailable: serverConfig.autoHttpsPort,
  });
}
let allowedOrigins = new Map();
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
const hostsDir = join(root, "native-hosts");
async function projectById(id) {
  if (!/^[a-f0-9]{24}$/.test(id)) return null;
  try {
    const host = await json(join(hostsDir, id, "access.json"));
    process.kill(host.pid, 0);
    let gateway;
    try {
      const g = await json(join(hostsDir, id, "native-gateway.json"));
      process.kill(g.pid, 0);
      gateway = new URL(g.localUrl);
    } catch {}
    return {
      id,
      cwd: await realpath(host.cwd),
      name: basename(host.cwd),
      gateway,
      instance: host.instance,
    };
  } catch {
    return null;
  }
}
async function projectForRead(id) {
  if (!/^[a-f0-9]{24}$/.test(id)) return null;
  return (
    (await projectById(id)) ||
    (await workspaceIndex(install, root, await projects())).find((p) => p.id === id) ||
    null
  );
}
async function projects() {
  const ids = await readdir(hostsDir).catch((e) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const hosts = await Promise.all(ids.map(projectById));
  return hosts.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
}
// Actor panes render their own transcript. Keep only the Leader session metadata.
function actorSession({ entries, ...state }) {
  return state;
}
// A pane acknowledges a transcript only after rendering it. Compare content rather
// than row counts so replacements, retries and changed tool results are detected.
function conditionalTranscript(view, field, known, scope) {
  const digest = (value) =>
    createHash("sha256").update(JSON.stringify(value)).digest("base64url");
  const rows = view[field];
  const versions = Array.isArray(rows) ? rows.map(digest) : null;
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
  "terminal.command",
  "dialog.answer",
  "runtime",
  "abort",
]);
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
    "entry",
    "api",
    "drafts",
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
  ["/attachments.js", "attachments.js"],
  ["/render.js", "render.js"],
  ["/commands.js", "commands.js"],
]);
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
const styleSources = [
  "base.css",
  "render.css",
  "history.css",
  "material.css",
  "preview-ui.css",
];
const css = Buffer.from(
  (
    await Promise.all(
      styleSources.map((file) => readFile(join(here, file), "utf8")),
    )
  ).join("\n"),
);
build.update("/workspace.css").update(css);
assets.set("/workspace.css", { bytes: css, packed: false });
const prefix = "/assets/" + build.digest("hex").slice(0, 20);
const index = assets
  .get("/")
  .bytes.toString()
  .replace(/(href|src)="\/(?!\/)/g, '$1="' + prefix + "/");
const zip = promisify(gzip);
const WS = requireInstall("ws");
const server = http.createServer(async (req, res) => {
  const output = (code, data) => {
    if (res.destroyed) return;
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  try {
    const ctx = resolveRequestContext({
      headers: req.headers,
      allowedOrigins,
      tailscaleLogin: tailnet?.login,
    });
    const url = new URL(req.url, ctx.origin);
    const path = url.pathname;
    if (req.method === "GET" && path === "/") {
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
      const accepts = (req.headers["accept-encoding"] || "")
        .split(",")
        .some((part) => {
          const [encoding, q] = part.trim().split(/\s*;\s*q=/i);
          return (
            encoding.toLowerCase() === "gzip" &&
            (q === undefined || Number(q) > 0)
          );
        });
      let bytes = asset.bytes;
      if (
        accepts &&
        (asset.packed ||
          (bytes.length > 2048 && /\.(js|mjs|css|html)$/.test(name)))
      ) {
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
    let input = {};
    if (
      req.headers["sec-fetch-site"] === "cross-site" &&
      path.startsWith("/api/")
    )
      return output(403, { error: "Invalid request origin" });
    if (req.method === "POST" && req.headers.origin !== ctx.origin)
      return output(403, { error: "Invalid request origin" });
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
    if (!isAuthenticated(req.headers.cookie, sessionCookieName, uiToken))
      return output(401, { error: "Sign in required" });
    if (req.method === "GET" && path === "/api/session-info") {
      return output(200, {
        ok: true,
        remote: !ctx.isLocal,
        localCapabilities: {
          folderPicker: ctx.isLocal && process.platform === "darwin",
          revealInFinder: ctx.isLocal && process.platform === "darwin",
        },
        tailscaleOrigin: tailnet?.origin ?? null,
      });
    }
    const artifact =
      /^\/api\/projects\/([a-f0-9]{24})\/(image|upload|download)$/.exec(path);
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
    if (req.method === "POST") {
      input = await readJsonBody(req);
    }
    if (req.method === "POST" && path === "/api/highlight")
      return output(200, await highlightCode(input));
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
        await run(
          join(install, "run-pi.sh"),
          ["web", "start", "--workspace", cwd, "--web"],
          { cwd: install, timeout: 90000 },
        );
      } catch {
        throw Error("Failed to start Host; check the project's Host logs");
      }
      const found = (await projects()).find((p) => p.cwd === cwd);
      if (!found?.gateway) throw Error("Project gateway is not ready yet");
      return output(200, { id: found.id });
    }
    const runtimeRoute =
      /^\/api\/worktrees\/([a-f0-9]{24})\/(runtime|timeline|experiments|topology|memory-entry|watch-job)$/.exec(
        path,
      );
    if (req.method === "GET" && runtimeRoute) {
      const treeId = runtimeRoute[1];
      const tree =
        (await projectById(treeId)) ||
        (await workspaceIndex(install, root, await projects())).find(
          (p) => p.id === treeId,
        );
      if (!tree) return output(404, { error: "Worktree not found" });
      const runtimeApi = await import(
        pathToFileURL(join(root, "lib/research-runtime.mjs"))
      );
      const scope = await runtimeApi.resolveResearchRuntime(tree.cwd, {
        runtimeRoot: join(root, "runtime/projects"),
      });
      const query = url.searchParams;
      if (runtimeRoute[2] === "watch-job") {
        const watch = await json(
          join(root, "supervisor", "watches.json"),
        ).catch(() => ({ watches: [] }));
        return output(
          200,
          watch.watches
            .filter(
              (w) =>
                w.kind === "slurm" &&
                String(w.jobId) === query.get("id") &&
                (w.workspaceKey
                  ? w.workspaceKey === scope.workspaceKey
                  : w.cwd === tree.cwd),
            )
            .map((w) => ({
              status: w.slurmState || w.status,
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
          pathToFileURL(join(root, "lib/research-memory-service.mjs"))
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
          pathToFileURL(join(root, "lib/project-view.mjs"))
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
      if (runtimeRoute[2] === "timeline")
        return output(
          200,
          actorTimeline(
            snapshot,
            scope.workspaceKey,
            runtimeApi,
            await runtimeApi.readRuntimeEvents(scope),
          ),
        );
      return output(200, runtimeRows(snapshot, scope.workspaceKey, runtimeApi));
    }
    if (req.method === "GET" && path === "/api/worktrees")
      return output(200, await workspaceIndex(install, root, await projects()));
    if (req.method === "GET" && path === "/api/projects")
      return output(
        200,
        (await projects()).map(({ id, name, cwd, gateway, instance }) => ({
          id,
          name,
          cwd,
          connected: !!gateway,
          instance,
        })),
      );
    const sessionRoute =
      /^\/api\/projects\/([a-f0-9]{24})\/(sessions|resume)$/.exec(path);
    if (sessionRoute) {
      const project = await projectById(sessionRoute[1]);
      if (
        !project?.gateway ||
        project.gateway.hostname !== "127.0.0.1" ||
        project.gateway.protocol !== "http:"
      )
        throw Error("Project is not connected");
      const directory = join(root, "sessions");
      if (req.method === "GET" && sessionRoute[2] === "sessions")
        return output(200, await listSessions(directory, project.cwd));
      if (req.method === "POST" && sessionRoute[2] === "resume") {
        if (input.instance !== project.instance)
          throw Error("Worktree Host changed");
        const token = new URLSearchParams(project.gateway.hash.slice(1)).get(
          "token",
        );
        const checkOtherOwners = async (target) => {
          const base = join(root, "native-hosts");
          await Promise.all(
            (await readdir(base)).map(async (dir) => {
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
              const reply = await residentRequest(rec);
              if (reply.state?.sessionId === target)
                throw Error("Session is currently open in another Host");
            }),
          );
        };
        return output(
          200,
          await resumeSession({
            directory,
            project,
            target: input.target,
            owner: input.sessionId,
            WS,
            Terminal: requireInstall("@xterm/headless").Terminal,
            cookie: cookieName(token) + "=" + token,
            checkOtherOwners,
          }),
        );
      }
    }
    const artifactRoute =
      /^\/api\/projects\/([a-f0-9]{24})\/(session-artifacts|session-image)$/.exec(
        path,
      );
    if (artifactRoute && req.method === "GET") {
      const p = await projectById(artifactRoute[1]);
      if (!p?.gateway) throw Error("Project is not connected");
      const params = url.searchParams;
      if (artifactRoute[2] === "session-image")
        return await sessionArtifacts(join(root, "sessions"), p, params, res);
      return output(
        200,
        await sessionArtifacts(join(root, "sessions"), p, params),
      );
    }
    const historyRoute =
      /^\/api\/projects\/([a-f0-9]{24})\/(history|usage)$/.exec(path);
    if (historyRoute && req.method === "GET") {
      const p = await projectById(historyRoute[1]);
      if (!p?.gateway) throw Error("Project is not connected");
      const id = url.searchParams.get("session");
      return output(
        200,
        await loadSessionHistory({
          sessionDir: join(root, "sessions"),
          sessionId: id,
          usageOnly: historyRoute[2] === "usage",
          leaf: url.searchParams.get("leaf"),
          cwd: p.cwd,
        }),
      );
    }
    const roleRoute = /^\/api\/projects\/([a-f0-9]{24})\/roles$/.exec(path);
    if (roleRoute && req.method === "GET") {
      const p = await projectById(roleRoute[1]);
      if (!p) throw Error("Project is not connected");
      return output(
        200,
        await roleSettings(
          install,
          p.cwd,
          url.searchParams.get("backend"),
        ),
      );
    }
    const frameRoute = /^\/api\/projects\/([a-f0-9]{24})\/frame-times$/.exec(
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
    const mediaRoute = /^\/api\/projects\/([a-f0-9]{24})\/media$/.exec(path);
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
      /^\/api\/projects\/([a-f0-9]{24})\/reveal$/.exec(path);
    if (revealRoute) {
      if (req.method !== "POST") return output(405, { error: "Method not allowed" });
      if (!ctx.isLocal)
        return output(403, { error: "This action is only available on the local Mac" });
      const project = await projectForRead(revealRoute[1]);
      if (!project) return output(404, { error: "Worktree not found" });
      return output(200, await revealInFinder(project.cwd, input.path));
    }
    const documentRoute =
      /^\/api\/projects\/([a-f0-9]{24})\/document\/(.+)$/.exec(path);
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
      /^\/api\/projects\/([a-f0-9]{24})\/file-tree$/.exec(path);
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
    const resolveFilesRoute =
      /^\/api\/projects\/([a-f0-9]{24})\/files\/resolve$/.exec(path);
    if (resolveFilesRoute) {
      if (req.method !== "POST") return output(405, { error: "Method not allowed" });
      const p = await projectForRead(resolveFilesRoute[1]);
      if (!p) throw Error("Project is not connected");
      return output(200, await resolveProjectFiles(p.cwd, input.items));
    }
    const fileRoute = /^\/api\/projects\/([a-f0-9]{24})\/file$/.exec(path);
    if (fileRoute && ["GET", "HEAD"].includes(req.method)) {
      const query = url.searchParams;
      if (req.method === "HEAD" && query.get("inline") !== "1")
        return output(405, { error: "Method not allowed" });
      const p = await projectForRead(fileRoute[1]);
      if (!p) throw Error("Project is not connected");
      return await projectFile(p.cwd, query, res, req);
    }
    const events = /^\/api\/projects\/([a-f0-9]{24})\/events$/.exec(path);
    if (events && req.method === "GET") {
      const gateway = (await projectById(events[1]))?.gateway;
      // A worktree switch can close the EventSource while host discovery awaits I/O.
      // Its close event has already fired, so no upstream socket should be opened.
      if (res.destroyed) return;
      if (
        !gateway ||
        gateway.hostname !== "127.0.0.1" ||
        gateway.protocol !== "http:"
      )
        throw Error("Project is not connected");
      const secret = new URLSearchParams(gateway.hash.slice(1)).get("token");
      const socket = new WS("ws://" + gateway.host + "/ws", {
        origin: gateway.origin,
        headers: { Cookie: cookieName(secret) + "=" + secret },
      });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      socket.on("message", (raw) => {
        try {
          const event = JSON.parse(raw);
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
            res.write(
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
            );
          }
          if (ended?.role === "assistant" && ended.stopReason === "error")
            res.write(
              "event: model-error\ndata: " +
                JSON.stringify(ended.errorMessage || "Model request failed") +
                "\n\n",
            );
          if (event.type === "notice")
            res.write(
              "event: notice\ndata: " +
                JSON.stringify({
                  message: String(event.message || ""),
                  kind: event.kind || "info",
                }) +
                "\n\n",
            );
          if (
            event.type === "agent_event" &&
            event.event?.assistantMessageEvent?.type === "text_delta"
          )
            res.write(
              "event: delta\ndata: " +
                JSON.stringify(event.event.assistantMessageEvent.delta) +
                "\n\n",
            );
          else if (event.type === "state" && event.state)
            res.write(
              "event: changed\ndata: " +
                JSON.stringify(actorSession(event.state)) +
                "\n\n",
            );
          else if (["dialog", "dialog_closed"].includes(event.type))
            res.write("event: changed\ndata: {}\n\n");
        } catch {}
      });
      socket.on("error", () => res.end());
      socket.on("close", () => res.end());
      res.on("close", () => socket.terminate());
      return;
    }
    const match = /^\/api\/projects\/([a-f0-9]{24})\/command$/.exec(path);
    if (!match || req.method !== "POST")
      return output(404, { error: "Endpoint not found" });
    const project = await projectById(match[1]);
    const url_gateway = project?.gateway;
    if (!url_gateway || url_gateway.protocol !== "http:" || url_gateway.hostname !== "127.0.0.1")
      throw Error("Project gateway is not connected");
    if (!allowed.has(input.method) || input.instance !== project.instance)
      throw Error("Project connection changed, please refresh");
    if (
      input.method === "terminal.command" &&
      !/^\/[a-z][\w-]*(?: [^\r\n\x00-\x1f]*)?$/i.test(
        input.params?.command || "",
      )
    )
      throw Error("Enter a single-line Pi command");
    const credential = new URLSearchParams(url_gateway.hash.slice(1)).get("token");
    if (input.method === "state") {
      const key = input.params?.sharedRead
        ? JSON.stringify([project.id, project.instance, "state"])
        : null;
      const { status, data } = await readWhilePending(key, async () => {
        const snap = await fetch(url_gateway.origin + "/api/session", {
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: { Cookie: cookieName(credential) + "=" + credential },
        });
        return { status: snap.status, data: await snap.json() };
      });
      if (res.destroyed) return;
      if (!data.result) return output(status, data);
      if (input.params?.view === "actor")
        return output(status, { ...data, result: actorSession(data.result) });
      if (typeof input.params?.knownTranscript === "string") {
        const result = conditionalTranscript(
          { ...data.result },
          "entries",
          input.params.knownTranscript,
          data.result.sessionId,
        );
        return output(status, { ...data, result });
      }
      return output(status, data);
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
    const { status, response } = await readWhilePending(key, async () => {
      const upstream = await fetch(url_gateway.origin + "/api/command", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(40000),
        headers: {
          Origin: url_gateway.origin,
          "Content-Type": "application/json",
          Cookie: cookieName(credential) + "=" + credential,
        },
        body: JSON.stringify({ ...input, transientRead: true }),
      });
      return { status: upstream.status, response: await upstream.json() };
    });
    if (res.destroyed) return;
    const data = { ...response };
    if (sidebar && data.ok)
      data.result = data.result.map(({ id, label, role, action }) => ({
        id,
        label,
        role,
        status: action?.status,
      }));
    if (input.method === "actor.read" && data.ok && data.result) {
      const view = preserveActorMarkdown(data.result);
      if (typeof known !== "string") data.result = view;
      else {
        const { id, label, role, model, thinking } = view.actor;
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
            actor: { id, label, role, model, thinking },
            job: {
              status,
              error,
              contextUsage,
              usage: view.job.usage,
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
                ...researchReceipt(row.tool, result?.details),
                recordId: row.tool === "record_experiment" ? result?.details?.id : undefined,
                args: toolArgs(args, row.tool),
                hits: memoryHits(result?.details, row.text, row.tool),
                command:
                  typeof args?.command === "string" ? args.command : undefined,
                exitCode: result?.exitCode,
                durationMs: result?.durationMs,
                diff: result?.details?.diff,
              };
            }),
          },
          "rows",
          known,
          [id, view.job.id, status === "failed" ? error : null],
        );
      }
    }
    return output(status, data);
  } catch (e) {
    if (!res.headersSent) output(e.status || 400, { error: e.message });
    else res.destroy();
  }
});

let tailnetServe = null;
let closing = false;
async function shutdown(signalName) {
  if (closing) return;
  closing = true;
  if (tailnetServe) await tailnetServe.stop().catch(() => {});
  server.closeAllConnections?.();
  await new Promise((resolveClose) => server.close(resolveClose));
  await removeUiStateIfOwned(root, process.pid);
  if (signalName) process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await new Promise((resolveListen, rejectListen) => {
  server.once("error", rejectListen);
  server.listen(serverConfig.port, "127.0.0.1", resolveListen);
});
const actualPort = server.address().port;
const localOrigin = "http://127.0.0.1:" + actualPort;
allowedOrigins = buildAllowedOrigins({
  port: actualPort,
  tailscaleOrigin: tailnet?.origin,
});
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
