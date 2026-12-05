import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveProjectFiles } from "./preview-server.mjs";
import { createShikiService } from "./highlight-server.mjs";
import {
  buildAllowedOrigins,
  formatSessionCookie,
  isAuthenticated,
  resolveInstallRoot,
  resolveRequestContext,
  uiSessionCookieName,
} from "./ui-auth.mjs";
import { buildLaunchAgentPlist } from "./ui-cli.mjs";

test("resolveProjectFiles batches resolution, basename lookup, and traversal rejection", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rpi-resolve-batch-"));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  try {
    git("init", "-q");
    await mkdir(join(cwd, "src"));
    await writeFile(join(cwd, "src", "app.py"), "print('hi')\n");
    await writeFile(join(cwd, "notes.md"), "# Notes\n");
    git("add", ".");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "init",
    );
    await writeFile(join(cwd, "src", "app.py"), "print('hi')\nprint('two')\n");

    const { results } = await resolveProjectFiles(cwd, [
      { path: "src/app.py" },
      { path: "app.py", basename: true },
      { path: "missing.txt" },
      { path: "../outside.txt" },
      { path: "notes.md" },
    ]);

    assert.equal(results.length, 5);
    assert.equal(results[0].exists, true);
    assert.equal(results[0].path, "src/app.py");
    assert.equal(results[0].diff.added, 1);

    assert.equal(results[1].exists, true);
    assert.equal(results[1].path, "src/app.py");

    assert.equal(results[2].exists, false);
    assert.equal(results[3].exists, false);

    assert.equal(results[4].exists, true);
    assert.equal(results[4].kind, "markdown");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("createShikiService caches highlighted token results across identical calls", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const install = await resolveInstallRoot(here);
  const highlight = createShikiService(install);
  const payload = { language: "javascript", code: "const x = 42;\n" };
  const first = await highlight(payload);
  const second = await highlight(payload);
  assert.strictEqual(second, first);
  assert.ok(Array.isArray(first.lines) && first.lines.length >= 1);
});

test("auth and origin helpers enforce local vs Tailscale dual-auth guarantees", () => {
  const allowedOrigins = buildAllowedOrigins({
    port: 8174,
    tailscaleOrigin: "https://mac.tail123.ts.net:8443",
  });

  const localCtx = resolveRequestContext({
    headers: { host: "127.0.0.1:8174" },
    allowedOrigins,
    tailscaleLogin: "alice@example.com",
  });
  assert.deepEqual(localCtx, {
    origin: "http://127.0.0.1:8174",
    isLocal: true,
    isTailscale: false,
  });

  const proxiedLocal = resolveRequestContext({
    headers: { host: "127.0.0.1:8174", "x-forwarded-for": "100.64.0.1" },
    allowedOrigins,
    tailscaleLogin: "alice@example.com",
  });
  assert.equal(proxiedLocal.isLocal, false);

  const tailnetCtx = resolveRequestContext({
    headers: {
      host: "mac.tail123.ts.net:8443",
      "tailscale-user-login": "alice@example.com",
    },
    allowedOrigins,
    tailscaleLogin: "alice@example.com",
  });
  assert.deepEqual(tailnetCtx, {
    origin: "https://mac.tail123.ts.net:8443",
    isLocal: false,
    isTailscale: true,
  });

  assert.throws(
    () =>
      resolveRequestContext({
        headers: {
          host: "mac.tail123.ts.net:8443",
          "tailscale-user-login": "mallory@example.com",
        },
        allowedOrigins,
        tailscaleLogin: "alice@example.com",
      }),
    /Tailscale identity/,
  );

  assert.throws(
    () =>
      resolveRequestContext({
        headers: { host: "192.168.1.5:8174" },
        allowedOrigins,
        tailscaleLogin: "alice@example.com",
      }),
    /Unrecognized host/,
  );

  const token = "a".repeat(43);
  const name = uiSessionCookieName(token);
  const cookie = formatSessionCookie({ cookieName: name, token, secure: true });
  assert.ok(cookie.includes("; HttpOnly; SameSite=Strict; Path=/;"));
  assert.ok(cookie.includes("; Secure"));
  assert.equal(isAuthenticated(cookie, name, token), true);
  assert.equal(isAuthenticated(cookie, name, "b".repeat(43)), false);
});

test("buildLaunchAgentPlist generates escaped macOS LaunchAgent XML with Tailscale & Homebrew PATH", () => {
  const xml = buildLaunchAgentPlist({
    nodePath: "/opt/homebrew/bin/node",
    serverPath: "/Users/me/Pi & Co/web/server.mjs",
    installRoot: "/Users/me/Pi & Co",
    logPath: "/Users/me/Pi & Co/.pi/web-ui/launchd.log",
    args: ["--port", "8174", "--tailscale"],
  });
  assert.ok(xml.includes("<string>com.research-pi.ui</string>"));
  assert.ok(xml.includes("<string>/Users/me/Pi &amp; Co/web/server.mjs</string>"));
  assert.ok(xml.includes("/Applications/Tailscale.app/Contents/MacOS"));
  assert.ok(xml.includes("/opt/homebrew/bin"));
  assert.ok(xml.includes("<key>RunAtLoad</key>\n  <true/>"));
  assert.ok(xml.includes("<key>KeepAlive</key>\n  <true/>"));
  assert.ok(xml.includes("<string>--tailscale</string>"));
});
