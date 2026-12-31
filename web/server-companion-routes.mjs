import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  peerJsonRequest,
  readFederationStatus,
  readPeerTokens,
  verifyInboundPeerToken,
} from "../.pi/lib/companion-federation.mjs";
import { isSpokeRole, readTwinSettings } from "../.pi/lib/companion-settings.mjs";
import { residentRequest } from "../.pi/lib/web-terminal.mjs";
import { buildDotsPlugin } from "./dots-plugin.mjs";

/**
 * Handle inbound `/api/companion/peer/*` federation requests.
 * Returns `{ handled: true }` when a response was sent, or `{ handled: false, peerAuthorized, path }`
 * when the request was authorized and rewritten to a local route (e.g. `/api/companion/host` or chat-proxy).
 */
export async function handleCompanionPeerRoute({
  req,
  path,
  url,
  output,
  companionDir,
  projectPaths,
  companion,
  readJsonBody,
}) {
  if (!path.startsWith("/api/companion/peer/")) {
    return { handled: false, peerAuthorized: false, path };
  }
  if (req.headers.origin || req.headers["sec-fetch-site"]) {
    output(403, { error: "Peer endpoint rejects browser origin headers" });
    return { handled: true, peerAuthorized: false, path };
  }
  if (!verifyInboundPeerToken(companionDir, req.headers.authorization)) {
    output(401, { error: "Unauthorized peer token" });
    return { handled: true, peerAuthorized: false, path };
  }
  if (req.method === "POST" && path === "/api/companion/peer/project-access") {
    const { handleProjectPeer } = await import("../.pi/lib/project-access.mjs");
    output(200, await handleProjectPeer(projectPaths, await readJsonBody(req)));
    return { handled: true, peerAuthorized: true, path };
  }
  if (req.method === "GET" && path === "/api/companion/peer/info") {
    output(200, readFederationStatus(companionDir));
    return { handled: true, peerAuthorized: true, path };
  }
  if (req.method === "POST" && path === "/api/companion/peer/signal") {
    output(200, await companion.handlePeerSignal(await readJsonBody(req)));
    return { handled: true, peerAuthorized: true, path };
  }
  if (req.method === "GET" && path === "/api/companion/peer/vault-snapshot") {
    output(200, companion.handleVaultSnapshot(url.searchParams.get("sinceCommit")));
    return { handled: true, peerAuthorized: true, path };
  }
  if (req.method === "POST" && path === "/api/companion/peer/rpc") {
    output(200, await companion.handlePeerRpc(await readJsonBody(req)));
    return { handled: true, peerAuthorized: true, path };
  }
  if (req.method === "POST" && path === "/api/companion/peer/forward") {
    output(200, await companion.handlePeerForward(await readJsonBody(req)));
    return { handled: true, peerAuthorized: true, path };
  }
  if (req.method === "POST" && path === "/api/companion/peer/ui") {
    output(200, await companion(await readJsonBody(req)));
    return { handled: true, peerAuthorized: true, path };
  }
  if (path === "/api/companion/peer/host" && ["GET", "POST"].includes(req.method)) {
    return { handled: false, peerAuthorized: true, path: "/api/companion/host" };
  }
  if (path.startsWith("/api/companion/peer/chat-proxy/")) {
    const tail = path.slice("/api/companion/peer/chat-proxy/".length);
    const canonical = await realpath(companionDir);
    const hubId = createHash("sha256").update(canonical).digest("hex").slice(0, 24);
    return { handled: false, peerAuthorized: true, path: `/api/projects/${hubId}/${tail}` };
  }
  output(404, { error: "Unknown peer endpoint" });
  return { handled: true, peerAuthorized: true, path };
}

/**
 * Forward federated Spoke chat requests for the Hub's Companion project over `proxyPeerHttp`.
 */
export async function handleFederatedCompanionProxy({
  req,
  res,
  path,
  url,
  peerAuthorized,
  federatedCompanionHostId,
  companionDir,
  proxyPeerHttp,
}) {
  if (peerAuthorized || !federatedCompanionHostId) return false;
  const fedChatMatch = /^\/api\/projects\/([a-f0-9]{24})\/(.+)$/.exec(path);
  if (!fedChatMatch || fedChatMatch[1] !== federatedCompanionHostId) return false;
  const fedSettings = readTwinSettings(companionDir);
  const { hubToken } = readPeerTokens(companionDir);
  if (isSpokeRole(fedSettings) && fedSettings.federation?.hub?.enabled && fedSettings.federation?.hub?.url && hubToken) {
    await proxyPeerHttp({
      req,
      res,
      targetOrigin: fedSettings.federation.hub.url,
      targetPath: `/api/companion/peer/chat-proxy/${fedChatMatch[2]}`,
      search: url.search,
      token: hubToken,
    });
    return true;
  }
  return false;
}

/**
 * Handle `/api/companion`, `/api/companion/host`, and `/api/companion/plugin.zip`.
 */
export async function handleCompanionRoutes({
  req,
  res,
  path,
  input,
  output,
  peerAuthorized,
  companion,
  companionDir,
  install,
  root,
  bridges,
  projectById,
  runHostCommand,
  invalidateWorkspaceState,
  setFederatedCompanionHostId,
}) {
  if (req.method === "POST" && path === "/api/companion") {
    output(200, await companion(input));
    return true;
  }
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
        if (remoteHost?.id) setFederatedCompanionHostId(remoteHost.id);
        output(200, { ...remoteHost, federatedViaHub: true });
        return true;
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
    if (!host || host.cwd !== canonical) {
      output(404, { error: "Companion Host is offline" });
      return true;
    }
    const bridge = await bridges.ensure(host);
    let connected = await bridge.waitConnected();
    if (req.method === "POST" && (reconnect ? input?.instance === host.instance : !connected)) {
      const reply = await residentRequest(host, "web.reconnect").catch(() => null);
      connected = reply?.accepted && reply.instance === host.instance
        ? await bridge.waitConnected()
        : false;
    }
    if (reconnect && !connected) {
      output(503, { error: "Companion is still disconnected. Restart the Companion Host when it is idle." });
      return true;
    }
    output(200, {
      id,
      cwd: host.cwd,
      name: "Companion",
      companion: true,
      connected,
      instance: host.instance,
    });
    return true;
  }
  if (req.method === "GET" && path === "/api/companion/plugin.zip") {
    const bytes = await buildDotsPlugin(install, root);
    res.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Disposition": 'attachment; filename="research-pi-companion.zip"',
    });
    res.end(bytes);
    return true;
  }
  return false;
}
