import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLE_SOURCES = [
  "base.css",
  "material.css",
  "composer-dialogs.css",
  "runtime.css",
  "preview-media.css",
  "companion.css",
];
const EXTRA_HASH_FILES = ["index.html", "diagram.html"];

async function collectSourceFiles(webDir) {
  const entries = await readdir(webDir, { withFileTypes: true });
  const jsFiles = entries
    .filter((d) => d.isFile() && d.name.endsWith(".js") && !d.name.endsWith(".test.js"))
    .map((d) => d.name)
    .sort();
  return ["../.pi/lib/compaction-limits.mjs", ...jsFiles, ...STYLE_SOURCES, ...EXTRA_HASH_FILES];
}

export async function computeWebSourceHash(webDir = HERE) {
  const hash = createHash("sha256");
  const files = await collectSourceFiles(webDir);
  for (const name of files) {
    const bytes = await readFile(join(webDir, name));
    hash.update(name).update("\0").update(bytes).update("\0");
  }
  return hash.digest("hex");
}

function collectStaticPreloads(metafile, outDir) {
  const outputs = metafile?.outputs || {};
  const byRel = new Map(Object.entries(outputs).map(([k, v]) => [resolve(k), v]));
  const entryKey = resolve(outDir, "entry.js");
  const seen = new Set();
  const walk = (absPath, includeWorkspaceDyn = false) => {
    const info = byRel.get(absPath);
    if (!info) return;
    for (const imp of info.imports || []) {
      if (imp.external) continue;
      const target = resolve(imp.path);
      const base = basename(target);
      if (dirname(target) !== resolve(outDir) || !base.endsWith(".js")) continue;
      if (imp.kind === "import-statement" || (includeWorkspaceDyn && imp.kind === "dynamic-import" && base.startsWith("workspace-"))) {
        if (!seen.has("/" + base)) {
          seen.add("/" + base);
          walk(target, false);
        }
      }
    }
  };
  walk(entryKey, true);
  return [...seen];
}

export async function buildWebBundle({ webDir = HERE, outDir = join(webDir, "dist") } = {}) {
  const esbuild = await import("esbuild");
  const sourceHash = await computeWebSourceHash(webDir);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const result = await esbuild.build({
    entryPoints: { entry: join(webDir, "entry.js") },
    bundle: true,
    plugins: [{
      name: "research-compaction",
      setup(build) {
        build.onResolve({ filter: /^\.\/compaction-limits\.js$/ }, () => ({
          path: resolve(webDir, "../.pi/lib/compaction-limits.mjs"),
        }));
      },
    }],
    splitting: true,
    format: "esm",
    minify: true,
    metafile: true,
    target: ["es2022"],
    outdir: outDir,
    chunkNames: "[name]-[hash]",
    external: ["./marked.js", "./purify.js", "./vendor/*"],
    logLevel: "silent",
  });

  // diagram-frame.js is loaded by diagram.html via classic <script defer> (no ESM).
  const diagSrc = await readFile(join(webDir, "diagram-frame.js"), "utf8");
  const diagMin = await esbuild.transform(diagSrc, { loader: "js", minify: true, target: "es2022" });
  await writeFile(join(outDir, "diagram-frame.js"), diagMin.code);

  const cssRaw = (await Promise.all(STYLE_SOURCES.map((f) => readFile(join(webDir, f), "utf8")))).join("\n");
  const cssMin = await esbuild.transform(cssRaw, { loader: "css", minify: true });
  await writeFile(join(outDir, "workspace.css"), cssMin.code);

  const outFiles = (await readdir(outDir)).filter((f) => f.endsWith(".js")).sort();
  const entryPreloads = collectStaticPreloads(result.metafile, outDir);
  const manifest = {
    sourceHash,
    jsFiles: outFiles,
    cssFile: "workspace.css",
    entryPreloads,
  };
  await writeFile(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = await buildWebBundle();
  process.stdout.write(
    `Built web bundle: ${manifest.jsFiles.length} JS files, preloads=${manifest.entryPreloads.length}, hash=${manifest.sourceHash.slice(0, 12)}\n`,
  );
}
