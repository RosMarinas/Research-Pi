import test from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  projectDocument,
  projectFile,
  revealInFinder,
} from "./preview-server.mjs";

class Capture extends Writable {
  constructor() {
    super();
    this.chunks = [];
    this.headers = {};
  }
  writeHead(status, headers = {}) {
    this.status = status;
    Object.assign(this.headers, headers);
    return this;
  }
  _write(chunk, encoding, done) {
    this.chunks.push(Buffer.from(chunk));
    done();
  }
  get body() {
    return Buffer.concat(this.chunks);
  }
  get json() {
    return JSON.parse(this.body.toString("utf8"));
  }
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), "rpi-preview-"));
  const cwd = join(root, "project");
  await mkdir(cwd);
  return { root, cwd };
}

test("HTML metadata avoids content reads; source is bounded and non-HTML source falls back", async () => {
  const { root, cwd } = await project();
  try {
    await writeFile(join(cwd, "page.html"), "<h1>Page</h1>");
    await writeFile(join(cwd, "large.html"), "<p>" + "x".repeat(600 * 1024));
    await writeFile(join(cwd, "code.py"), "print('ok')\n");

    const metadata = new Capture();
    await projectFile(cwd, new URLSearchParams({ path: "page.html" }), metadata);
    assert.equal(metadata.json.kind, "html");
    assert.equal(metadata.json.path, "page.html");
    assert.equal(Object.hasOwn(metadata.json, "text"), false);
    assert.equal(Object.hasOwn(metadata.json, "truncated"), false);

    const source = new Capture();
    await projectFile(
      cwd,
      new URLSearchParams({ path: "large.html", source: "1" }),
      source,
    );
    assert.equal(source.json.kind, "html");
    assert.equal(source.json.source, true);
    assert.equal(source.json.truncated, true);
    assert.ok(Buffer.byteLength(source.json.text) <= 512 * 1024);

    const code = new Capture();
    await projectFile(
      cwd,
      new URLSearchParams({ path: "code.py", source: "1" }),
      code,
    );
    assert.equal(code.json.kind, "text");
    assert.equal(code.json.text, "print('ok')\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("PDF metadata stays small and inline endpoint supports byte ranges", async () => {
  const { root, cwd } = await project();
  try {
    const bytes = Buffer.from("%PDF-1.7\n0123456789\n%%EOF\n");
    await writeFile(join(cwd, "paper.pdf"), bytes);

    const metadata = new Capture();
    await projectFile(cwd, new URLSearchParams({ path: "paper.pdf" }), metadata);
    assert.equal(metadata.json.kind, "pdf");
    assert.equal(metadata.json.size, bytes.length);
    assert.equal(Object.hasOwn(metadata.json, "text"), false);
    assert.equal(Object.hasOwn(metadata.json, "truncated"), false);

    const partial = new Capture();
    await projectFile(
      cwd,
      new URLSearchParams({ path: "paper.pdf", inline: "1" }),
      partial,
      { method: "GET", headers: { range: "bytes=5-10" } },
    );
    assert.equal(partial.status, 206);
    assert.equal(partial.headers["Content-Type"], "application/pdf");
    assert.equal(partial.headers["Content-Range"], "bytes 5-10/" + bytes.length);
    assert.deepEqual(partial.body, bytes.subarray(5, 11));

    const invalid = new Capture();
    await projectFile(
      cwd,
      new URLSearchParams({ path: "paper.pdf", inline: "1" }),
      invalid,
      { method: "GET", headers: { range: "bytes=999-" } },
    );
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers["Content-Range"], "bytes */" + bytes.length);

    const head = new Capture();
    await projectFile(
      cwd,
      new URLSearchParams({ path: "paper.pdf", inline: "1" }),
      head,
      { method: "HEAD", headers: {} },
    );
    assert.equal(head.status, 200);
    assert.equal(head.headers["Content-Length"], bytes.length);
    assert.equal(head.body.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("document endpoint streams full HTML and local dependencies under restrictive CSP", async () => {
  const { root, cwd } = await project();
  try {
    await mkdir(join(cwd, "docs", "assets"), { recursive: true });
    const html = "<!doctype html><link rel=\"stylesheet\" href=\"assets/site.css\">" +
      "<img src=\"assets/pixel.svg\">" +
      "<script>window.bad = true</script>" +
      "<p>" + "x".repeat(700 * 1024) + "</p>";
    await writeFile(join(cwd, "docs", "index.html"), html);
    await writeFile(join(root, "outside.html"), "outside");
    await writeFile(join(cwd, "docs", "assets", "site.css"), "body { color: red }");
    await writeFile(
      join(cwd, "docs", "assets", "pixel.svg"),
      "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>",
    );
    await writeFile(join(cwd, "docs", "assets", "script.js"), "alert(1)");

    const page = new Capture();
    await projectDocument(
      cwd,
      "docs/index.html",
      { method: "GET" },
      page,
      "http://127.0.0.1:8174/api/projects/0123456789abcdef01234567/document/",
    );
    assert.equal(page.status, 200);
    assert.equal(page.headers["Content-Type"], "text/html; charset=utf-8");
    assert.equal(page.headers["Content-Security-Policy"].includes("sandbox allow-same-origin"), true);
    assert.equal(page.headers["Content-Security-Policy"].includes("script-src 'none'"), true);
    assert.equal(page.headers["Content-Security-Policy"].includes("form-action 'none'"), true);
    assert.equal(page.headers["Content-Security-Policy"].includes("default-src 'none'"), true);
    assert.equal(page.headers["Content-Security-Policy"].includes(" 'self'"), false);
    assert.equal(page.headers["Content-Security-Policy"].includes("/api/projects/0123456789abcdef01234567/document/"), true);
    assert.equal(page.body.toString("utf8"), html);

    const css = new Capture();
    await projectDocument(cwd, "docs/assets/site.css", { method: "GET" }, css, "http://127.0.0.1:8174/api/projects/0123456789abcdef01234567/document/");
    assert.equal(css.headers["Content-Type"], "text/css; charset=utf-8");
    assert.equal(css.body.toString("utf8"), "body { color: red }");

    const svg = new Capture();
    await projectDocument(cwd, "docs/assets/pixel.svg", { method: "GET" }, svg, "http://127.0.0.1:8174/api/projects/0123456789abcdef01234567/document/");
    assert.equal(svg.headers["Content-Type"], "image/svg+xml");
    assert.equal(svg.headers["Content-Security-Policy"].includes("script-src 'none'"), true);
    assert.equal(svg.headers["Content-Security-Policy"].includes(" 'self'"), false);

    await assert.rejects(
      projectDocument(cwd, "docs/assets/script.js", { method: "GET" }, new Capture(), "http://127.0.0.1:8174/api/projects/0123456789abcdef01234567/document/"),
      /not allowed/,
    );
    await assert.rejects(
      projectDocument(cwd, "../outside.html", { method: "GET" }, new Capture(), "http://127.0.0.1:8174/api/projects/0123456789abcdef01234567/document/"),
      /outside the current project/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Finder reveal uses an argument array and refuses paths outside the worktree", async () => {
  const { root, cwd } = await project();
  try {
    await mkdir(join(cwd, "sub dir"));
    const file = join(cwd, "sub dir", "file name.txt");
    await writeFile(file, "x");
    let invocation;
    const launch = async (command, args, options) => {
      invocation = { command, args, options };
      return {};
    };
    assert.deepEqual(
      await revealInFinder(cwd, "sub dir/file name.txt", launch, "darwin"),
      { ok: true },
    );
    assert.equal(invocation.command, "/usr/bin/open");
    assert.deepEqual(invocation.args, ["-R", await realpath(file)]);
    const outside = join(root, "outside.txt");
    await writeFile(outside, "secret");
    await assert.rejects(
      revealInFinder(cwd, "../outside.txt", launch, "darwin"),
      /outside the current project/,
    );
    await assert.rejects(
      revealInFinder(cwd, "sub dir/file name.txt", launch, "linux"),
      /requires macOS/,
    );
    await symlink(outside, join(cwd, "escape.txt"));
    await assert.rejects(
      revealInFinder(cwd, "escape.txt", launch, "darwin"),
      /outside the current project/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
