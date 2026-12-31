import {
  canRevealInFinder,
  formatSessionCookie,
  isAuthenticated,
  secretEquals,
} from "./ui-auth.mjs";
import { readTwinSettings } from "../.pi/lib/companion-settings.mjs";

/**
 * Enforce browser origin checks, handle `/api/local-session`, `/api/login`, `/api/logout`,
 * and verify session cookie authentication for non-peer requests.
 * Returns `{ handled: true }` when a response was already sent, or `{ handled: false, allowFinder }`.
 */
export async function handleAuthRoutes({
  req,
  res,
  path,
  ctx,
  output,
  peerAuthorized,
  readJsonBody,
  sessionCookieName,
  uiToken,
  tailnet,
}) {
  if (!peerAuthorized) {
    if (
      req.headers["sec-fetch-site"] === "cross-site" &&
      path.startsWith("/api/")
    ) {
      output(403, { error: "Invalid request origin" });
      return { handled: true };
    }
    if (req.method === "POST" && req.headers.origin !== ctx.origin) {
      output(403, { error: "Invalid request origin" });
      return { handled: true };
    }
  }

  const secureCookie = ctx.origin.startsWith("https:");
  if (req.method === "POST" && path === "/api/local-session") {
    if (!ctx.isLocal) {
      output(403, { error: "Remote access requires token sign-in" });
      return { handled: true };
    }
    res.setHeader(
      "Set-Cookie",
      formatSessionCookie({
        cookieName: sessionCookieName,
        token: uiToken,
        secure: secureCookie,
      }),
    );
    output(200, { ok: true, remote: false });
    return { handled: true };
  }
  if (req.method === "POST" && path === "/api/login") {
    const body = await readJsonBody(req);
    if (!secretEquals(String(body.token || "").trim(), uiToken)) {
      output(401, { error: "Invalid access token" });
      return { handled: true };
    }
    res.setHeader(
      "Set-Cookie",
      formatSessionCookie({
        cookieName: sessionCookieName,
        token: uiToken,
        secure: secureCookie,
      }),
    );
    output(200, { ok: true, remote: !ctx.isLocal });
    return { handled: true };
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
    output(200, { ok: true });
    return { handled: true };
  }
  if (!peerAuthorized && !isAuthenticated(req.headers.cookie, sessionCookieName, uiToken)) {
    output(401, { error: "Sign in required" });
    return { handled: true };
  }

  const allowFinder = !peerAuthorized && canRevealInFinder(ctx, req.headers, tailnet);
  if (req.method === "GET" && path === "/api/session-info") {
    output(200, {
      ok: true,
      remote: !ctx.isLocal,
      localCapabilities: {
        folderPicker: ctx.isLocal && process.platform === "darwin",
        revealInFinder: allowFinder,
      },
      tailscaleOrigin: tailnet?.origin ?? null,
    });
    return { handled: true };
  }

  return { handled: false, allowFinder };
}

/**
 * Handle `/api/project-access` GET (report) and POST (revoke) endpoints.
 */
export async function handleProjectAccessRoute({
  req,
  path,
  input,
  output,
  peerAuthorized,
  companionDir,
  projectPaths,
}) {
  if (peerAuthorized || path !== "/api/project-access" || !["GET", "POST"].includes(req.method)) {
    return false;
  }
  const { projectAccessReport, revokeProjectGrant } = await import("../.pi/lib/project-access-store.mjs");
  if (
    req.method === "POST" &&
    (input.action !== "revoke" || typeof input.id !== "string" || !revokeProjectGrant(projectPaths, input.id))
  ) {
    output(404, { error: "Unknown local project grant" });
    return true;
  }
  output(200, {
    nodeId: readTwinSettings(companionDir).federation.nodeId,
    ...projectAccessReport(projectPaths),
  });
  return true;
}
