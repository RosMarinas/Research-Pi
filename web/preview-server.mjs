import { open, realpath, stat as statPath } from "node:fs/promises";
import {
  resolve,
  relative,
  isAbsolute,
  basename,
  extname,
  sep,
} from "node:path";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { imageType, imageDimensions, mediaType } from "./files.mjs";
import { projectMedia } from "./media-server.mjs";
const run = promisify(execFile);

function kindFor(path, image, video) {
  if (image) return "image";
  const ext = extname(path).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "html";
  if (video) return "video";
  if ([".json", ".jsonc"].includes(ext)) return "json";
  if ([".csv", ".tsv"].includes(ext)) return "csv";
  if ([".diff", ".patch"].includes(ext)) return "diff";
  if ([".md", ".markdown"].includes(ext)) return "markdown";
  if (ext === ".pdf") return "pdf";
  return "text";
}

const documentTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".ico", "image/x-icon"],
  [".svg", "image/svg+xml"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".pdf", "application/pdf"],
]);
function documentCsp(resourcePrefix) {
  const url = new URL(resourcePrefix);
  if (
    !/^https?:$/.test(url.protocol) ||
    !/^\/api\/projects\/[a-f0-9]{24}(?:-analysis)?\/document\/$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw Error("Invalid document resource prefix");
  const source = url.origin + url.pathname;
  return [
    "sandbox allow-same-origin",
    "default-src 'none'",
    "img-src " + source + " data:",
    "style-src " + source + " 'unsafe-inline'",
    "font-src " + source + " data:",
    "media-src " + source,
    "connect-src 'none'",
    "script-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

async function safeProjectPath(cwd, requested) {
  if (
    typeof requested !== "string" ||
    !requested ||
    requested.length > 4096 ||
    requested.includes("\0") ||
    isAbsolute(requested)
  )
    throw Error("Invalid project path");
  const base = await realpath(cwd);
  const target = await realpath(resolve(base, requested)).catch(() => null);
  if (!target) throw Error("File not found in the current project");
  const path = relative(base, target);
  if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path))
    throw Error("File is outside the current project");
  return { base, target, path };
}


export async function projectDocument(cwd, requested, req, res, resourcePrefix) {
  const { target, path } = await safeProjectPath(cwd, requested);
  const ext = extname(path).toLowerCase();
  const video = mediaType(path);
  const type = documentTypes.get(ext) || video;
  if (!type) throw Error("This document resource type is not allowed");
  const csp = documentCsp(resourcePrefix);
  if (type === "application/pdf" || video) {
    if (typeof res.setHeader === "function") {
      res.setHeader("Content-Security-Policy", csp);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
    }
    const normalizedReq = req?.headers ? req : { ...req, headers: {} };
    return await projectMedia(cwd, path, normalizedReq, res, type);
  }
  const file = await open(target, "r");
  try {
    const info = await file.stat();
    if (!info.isFile()) throw Error("This path is a directory");
    const headers = {
      "Content-Type": type,
      "Content-Length": info.size,
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": csp,
    };
    res.writeHead(200, headers);
    if (req?.method === "HEAD") return res.end();
    await pipeline(file.createReadStream({ autoClose: false }), res);
  } finally {
    await file.close();
  }
}

export async function revealInFinder(
  cwd,
  requested,
  launch = run,
  platform = process.platform,
) {
  if (platform !== "darwin") throw Error("Reveal in Finder requires macOS");
  const { target } = await safeProjectPath(cwd, requested);
  await launch("/usr/bin/open", ["-R", target], {
    timeout: 5000,
    maxBuffer: 64 * 1024,
  });
  return { ok: true };
}

const diffBatches = new Map();
function diffStat(base, path) {
  // One status read for file chips drawn in the same batch, scoped to their paths.
  let batch = diffBatches.get(base);
  if (!batch) {
    batch = new Map();
    diffBatches.set(base, batch);
    setTimeout(async () => {
      diffBatches.delete(base);
      const results = new Map(),
        paths = [...batch.keys()];
      for (let i = 0; i < paths.length; i += 128) {
        try {
          const { stdout } = await run(
            "git",
            [
              "--literal-pathspecs",
              "diff",
              "--relative",
              "--numstat",
              "--no-renames",
              "-z",
              "HEAD",
              "--",
              ...paths.slice(i, i + 128),
            ],
            { cwd: base, timeout: 2500, maxBuffer: 1024 * 1024 },
          );
          for (const row of stdout.split("\0")) {
            const match = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(row);
            if (match)
              results.set(match[3], {
                added: Number(match[1]),
                removed: Number(match[2]),
              });
          }
        } catch {
          /* No Git status for this batch. */
        }
      }
      for (const [file, waiters] of batch)
        for (const resolve of waiters) resolve(results.get(file) || null);
    }, 12);
  }
  return new Promise((resolve) => {
    const pending = batch.get(path) || [];
    pending.push(resolve);
    batch.set(path, pending);
  });
}
const gitNames = new Map();
const GIT_NAMES_TTL_MS = 15_000;
let gitNamesSweepTimer = null;
function ensureGitNamesSweep() {
  if (gitNamesSweepTimer) return;
  gitNamesSweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of gitNames) {
      if (now - entry.at > GIT_NAMES_TTL_MS) gitNames.delete(k);
    }
    if (gitNames.size === 0) {
      clearInterval(gitNamesSweepTimer);
      gitNamesSweepTimer = null;
    }
  }, 20_000);
  gitNamesSweepTimer.unref();
}
async function uniqueFile(base, name) {
  let entry = gitNames.get(base);
  if (!entry || Date.now() - entry.at > GIT_NAMES_TTL_MS) {
    const read = run("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd: base,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 2500,
    })
      .then(({ stdout }) => {
        const map = new Map();
        for (const path of stdout.split("\0").filter(Boolean)) {
          const key = basename(path);
          if (!map.has(key)) map.set(key, path);
          else if (map.get(key) !== path) map.set(key, null);
        }
        return map;
      })
      .catch(() => new Map());
    entry = { at: Date.now(), read };
    gitNames.set(base, entry);
    if (gitNames.size > 8) gitNames.delete(gitNames.keys().next().value);
    ensureGitNamesSweep();
  }
  const path = (await entry.read).get(name);
  return path ? realpath(resolve(base, path)).catch(() => null) : null;
}
async function resolveTarget(base, requested, allowBasename) {
  if (typeof requested !== "string" || !requested || requested.length > 4096 || requested.includes("\0"))
    return { target: null, path: null, escaped: false };
  const absolute = resolve(base, requested);
  let target = await realpath(absolute).catch(() => null);
  if (
    !target &&
    allowBasename &&
    relative(base, absolute) === basename(absolute)
  )
    target = await uniqueFile(base, basename(absolute));
  if (!target) return { target: null, path: null, escaped: false };
  const path = relative(base, target);
  if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path))
    return { target: null, path: null, escaped: true };
  return { target, path, escaped: false };
}

function fileExistsSummary(path, size, diff) {
  const ext = extname(path).toLowerCase();
  const video = mediaType(path);
  return {
    path,
    exists: true,
    diff,
    size,
    kind: kindFor(path, null, video),
    mime: video || (ext === ".pdf" ? "application/pdf" : null),
  };
}

export async function resolveProjectFiles(cwd, items) {
  if (!Array.isArray(items) || items.length > 200)
    throw Error("Invalid file resolution batch");
  const base = await realpath(cwd);
  const results = await Promise.all(
    items.map(async (item) => {
      const requested = typeof item?.path === "string" ? item.path : "";
      const resolved = await resolveTarget(base, requested, Boolean(item?.basename));
      if (!resolved.target) return { exists: false };
      try {
        const info = await statPath(resolved.target);
        if (!info.isFile()) return { exists: false };
        return fileExistsSummary(
          resolved.path,
          info.size,
          await diffStat(base, resolved.path),
        );
      } catch {
        return { exists: false };
      }
    }),
  );
  return { results };
}

export async function projectFile(cwd, query, res, req) {
  const base = await realpath(cwd),
    requested = query.get("path") || "";
  const resolved = await resolveTarget(base, requested, query.get("basename") === "1");
  if (resolved.escaped) throw Error("File is outside the current project");
  const { target, path } = resolved;
  if (!target && query.get("exists") === "1") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ exists: false }));
    return;
  }
  if (!target) throw Error("File not found in the current project");
  const ext = extname(path).toLowerCase();
  const video = mediaType(path);
  if (query.get("inline") === "1") {
    if (ext !== ".pdf") throw Error("Inline preview is only available for PDF");
    return await projectMedia(cwd, path, req, res, "application/pdf");
  }
  const f = await open(target, "r");
  try {
    const stat = await f.stat();
    if (!stat.isFile()) throw Error("This path is a directory");
    if (query.get("download") === "1") {
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition":
          "attachment; filename*=UTF-8''" + encodeURIComponent(basename(path)),
      });
      await pipeline(f.createReadStream({ autoClose: false }), res);
      return;
    }
    if (query.get("exists") === "1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          fileExistsSummary(path, stat.size, await diffStat(base, path)),
        ),
      );
      return;
    }
    if (query.get("compare") === "head") {
      let text = "";
      let tracked = true;
      try {
        await run("git", ["ls-files", "--error-unmatch", "--", path], {
          cwd: base,
          timeout: 5000,
          maxBuffer: 64 * 1024,
        });
      } catch (error) {
        if (error.code !== 1) throw Error("Git cannot read this worktree");
        tracked = false;
      }
      if (tracked) {
        const context =
          stat.size <= 512 * 1024 ? "--unified=1000000" : "--unified=3";
        try {
          text = (
            await run(
              "git",
              [
                "diff",
                "--no-ext-diff",
                "--no-color",
                context,
                "HEAD",
                "--",
                path,
              ],
              { cwd: base, timeout: 5000, maxBuffer: 2 * 1024 * 1024 },
            )
          ).stdout;
        } catch (error) {
          throw Error(
            error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
              ? "Diff exceeds 2 MiB"
              : "Unable to compare with HEAD",
          );
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          path,
          kind: "diff",
          tracked,
          text: tracked
            ? text || "The file matches HEAD."
            : "This file is not tracked by Git, so it cannot be compared with HEAD.",
        }),
      );
      return;
    }
    if (ext === ".pdf") {
      const metadata = { path, size: stat.size, kind: "pdf" };
      if (query.get("hover") === "1") {
        metadata.preview = "";
        metadata.diff = await diffStat(base, path);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(metadata));
      return;
    }
    if (query.get("hover") === "1") {
      const sampleBuffer = Buffer.alloc(Math.min(stat.size, 32 * 1024));
      const { bytesRead } = await f.read(
        sampleBuffer,
        0,
        sampleBuffer.length,
        0,
      );
      const sample = sampleBuffer.subarray(0, bytesRead);
      const image = imageType(sample);
      const kind = kindFor(path, image, video);
      let preview = "";
      if (!image && !video && kind !== "pdf" && !sample.includes(0)) {
        const text = new TextDecoder("utf-8").decode(sample);
        preview = text.split(/\r?\n/).slice(0, 20).join("\n");
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          path,
          size: stat.size,
          kind,
          preview,
          diff: await diffStat(base, path),
        }),
      );
      return;
    }
    const html = ext === ".html" || ext === ".htm";
    if (html && query.get("source") === "1") {
      const limit = 512 * 1024;
      const buf = Buffer.alloc(Math.min(stat.size, limit));
      const { bytesRead } = await f.read(buf, 0, buf.length, 0);
      const sample = buf.subarray(0, bytesRead);
      const text = new TextDecoder("utf-8").decode(sample, {
        stream: stat.size > bytesRead,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          path,
          size: stat.size,
          kind: "html",
          source: true,
          text,
          truncated: stat.size > bytesRead,
        }),
      );
      return;
    }
    if (html) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ path, size: stat.size, kind: "html" }));
      return;
    }
    const metadataOnly = query.get("meta") === "1";
    const buf = Buffer.alloc(
      Math.min(stat.size, metadataOnly ? 256 * 1024 : 512 * 1024),
    );
    const { bytesRead } = await f.read(buf, 0, buf.length, 0);
    const sample = buf.subarray(0, bytesRead);
    const image = imageType(sample),
      dimensions = image ? imageDimensions(sample, image) : null;
    let kind = kindFor(path, image, video),
      text = "";
    if (!image && !video && kind !== "pdf") {
      try {
        if (sample.includes(0)) throw Error();
        text = new TextDecoder("utf-8", { fatal: true }).decode(sample, {
          stream: stat.size > bytesRead,
        });
        if (ext === ".ansi" || /\u001b\[[0-9;]*m/.test(text)) kind = "ansi";
      } catch {
        if (!text) kind = "binary";
      }
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        path,
        size: stat.size,
        kind,
        width: dimensions?.width || null,
        height: dimensions?.height || null,
        text: metadataOnly ? "" : text,
        truncated: !metadataOnly && stat.size > bytesRead,
      }),
    );
  } finally {
    await f.close();
  }
}
