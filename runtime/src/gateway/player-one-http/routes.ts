import { handleA2aSharedAvatarRequest } from "../../a2a/profile/avatar-route.js";
import {
  AVATAR_POOL_CACHE_CONTROL,
  AVATAR_VERSION_PARAM,
  isAvatarNotModified,
  resolveAvatarCacheHeaders,
} from "../../agents/avatar-cache.js";
import { AVATAR_OPEN_FLAGS, loadAgentAvatarHttpImage } from "../../agents/avatar-http-image.js";
import type { AgentAvatarHttpImage } from "../../agents/avatar-http-image.js";
import { handleGeneratedAvatarRequest } from "../../agents/generated-avatar.js";
import { initHostSite, reconcileHostApps } from "../../agents/tools/host-site.js";
import { serveFileHttpHandler } from "../../agents/tools/serve-file.js";
import { createBrandingHttpHandler } from "../../branding/http-handler.js";
import { readBrandingIndex } from "../../branding/materialise.js";
import { resolveAvatarAssetsDir, resolveAvatarPoolDir } from "../../canon/avatar-assets.js";
import { playerOneWorkspaceDir, resolvePlayerOneConfigHome } from "../../canon/paths.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { registerPlayerOneAdminCompatibilityRoute } from "../../platform/player-one-admin/compat-http.js";
import { readSiteSettings, toClientSettings } from "../../platform/site-settings.js";
import { configureProjectAvatarStorage, handleProjectAvatarHttpRequest } from "../../projects/avatars.js";
import { handleWebPictureRequest } from "../../web-pictures/route.js";
// eslint-disable-next-line -- verbatim-move alias for the seam name
const getConfigHome = (): string => resolvePlayerOneConfigHome();
// eslint-disable-next-line -- verbatim-move alias for the seam name
const resolveWorkspaceDir = playerOneWorkspaceDir;
import * as fs from "fs/promises";
import type { FileHandle } from "fs/promises";
import * as nodePath from "path";
import { admitA2aHostedContext } from "../../a2a/conversation/admission.js";
import { installA2aReplyPokeCallback } from "../../a2a/conversation/reply-poke.js";
import { a2aOfferedFilesFor } from "../../a2a/files/conversation-files-offer.js";
import { installA2aInstanceTransfer } from "../../a2a/files/instance-transfer-adapter.js";
import { A2A_OPEN_ROUTE_PREFIX, a2aOpenHttpHandler, configureA2aOpenRoute } from "../../a2a/http/open-route.js";
import { a2aHttpHandler } from "../../a2a/http/pairing-route.js";
import {
  A2A_AGENT_ROUTE_PREFIX,
  a2aProtocolHttpHandler,
  configureA2aProtocolRoute,
} from "../../a2a/http/protocol-route.js";
import { admitA2aChatJoin } from "../../a2a/invites/join-host.js";
import { A2A_HTTP_ROUTE_PREFIX } from "../../a2a/pairing/peer-client.js";
import { bindA2aSdkTransport } from "../../a2a/transport/bind.js";
import { abortEmbeddedPiRun } from "../../agents/pi-embedded-runner/runs.js";
import { installBackupMove } from "../../backup/move/consumer.js";
import { BACKUP_MOVE_LISTING_ROUTE_PATH, backupMoveListingHttpHandler } from "../../backup/move/listing-route.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { MCP_HTTP_PATH, mcpHttpHandler } from "../../mcp-server/http-route.js";
import { registerCoreHttpRoute } from "../../plugins/core-registrations.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import { isValidAgentId } from "../../routing/session-key.js";
import { SHARE_JOIN_ROUTE_PREFIX, shareJoinHttpHandler } from "../../sharing/http/join-route.js";
import { SHARE_MEMBER_ROUTE_PREFIX, shareMemberHttpHandler } from "../../sharing/http/member-route.js";
import { installSharing } from "../../sharing/install.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { authorizesOperatorWrite, jobsHttpHandler } from "./handler.js";

/**
 * Register every HTTP route the plugin owns:
 *
 *   - `/internal/...` — legacy site, domain and binding compatibility routes,
 *     restricted to the configured internal listener and shared secret
 *   - `/__jobs__/...` — workspace file serving with range requests +
 *     chunked upload sessions + voice session/credential endpoints
 *   - `/__files__/...` — generic file-serve handler (skill assets,
 *     workspace media). The handler also dispatches host_site
 *     directory mounts on a token-match, so multi-file static sites
 *     piggy-back on this same route (see runtime/src/agents/tools/host-site.ts).
 *   - `/__branding__/...` — operator-customisable branding assets
 *     (logo, favicon, theme) read from a stateDir-rooted directory
 *   - `/__avatars__/<agentId>` — agent avatar lookup. Replaces the
 *     inline base64 data URL that `agents.list` used to embed (G1 fork
 *     patch in player-one/src/gateway/session-utils.ts). The UI lazy-loads
 *     each avatar on demand via a normal <img> fetch.
 *     Project images and cached project icons share this hosted-asset route.
 *
 * The avatar handler does its own path-traversal guard (the resolved
 * avatar path must stay inside the workspace directory) so a crafted
 * agentId can't be used to read arbitrary files.
 */
/**
 * Install Player One's HTTP surface as CORE routes (plugin-migration chunk 23,
 * ruling R1): the same seven registrations the plugin used to make, byte-for-
 * byte, registered onto the core route list the plugins-http dispatcher
 * appends after the active registry's routes. `api` below is a local recorder
 * with the two members the registrations ever used.
 */
export function installPlayerOneHttpRoutes(): void {
  const stateDir = resolvePlayerOneStateDir();
  const log = createSubsystemLogger("player-one-http");
  const api = {
    registerHttpRoute: registerCoreHttpRoute,
    logger: log,
    // host-site's post bridge and owner notices land turns through
    // `runtime.subagent`; the recorder carried no runtime from chunk 23 to
    // local-ai #4, and every interactive mount's `__post__` answered 503.
    // The same factory the registrations installer hands out.
    runtime: createPluginRuntime(),
  };
  configureProjectAvatarStorage(stateDir);
  registerPlayerOneAdminCompatibilityRoute(api);
  api.registerHttpRoute({
    path: "/__jobs__",
    handler: jobsHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  initHostSite(stateDir, api);
  // Autostart permanently-hosted apps so a gateway/pod restart doesn't take the
  // operator's properties down. The container only relaunches the runtime on
  // boot, so this in-process reconciler IS the autostart. Guarded so an
  // in-process SIGUSR1 restart (PLAYER_ONE_NO_RESPAWN=1) doesn't double-run, and
  // fired async so it never blocks plugin registration.
  const bootGlobal = globalThis as Record<string, unknown>;
  if (!bootGlobal.__hostAppReconcilerStarted) {
    bootGlobal.__hostAppReconcilerStarted = true;
    void reconcileHostApps()
      .then((r) => {
        if (r.total > 0) {
          api.logger.info(`[host_site] autostart: launched ${r.launched}/${r.total} permanent app(s)`);
        }
      })
      .catch((err) =>
        api.logger.warn(`[host_site] boot autostart failed: ${err instanceof Error ? err.message : String(err)}`),
      );
  }
  api.registerHttpRoute({
    path: "/__files__",
    handler: serveFileHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  api.registerHttpRoute({
    path: "/__branding__",
    handler: createBrandingHttpHandler(stateDir, async () => {
      const s = await readSiteSettings(stateDir);
      // Same client shape as the site.settings.get RPC: has* flags from the
      // materialised index, no image dataURLs. This endpoint is reachable
      // without the runtime bearer token (favicons/manifest load pre-auth),
      // and the login screen reads it to brand itself before sign-in — the
      // raw settings must never be echoed here. helpUrl is omitted too:
      // nothing pre-auth consumes it, and this route serves with CORS *,
      // so the operator's help-desk URL stays off the anonymous surface.
      const client = toClientSettings(s, await readBrandingIndex(stateDir), { includeHelpUrl: false });
      return {
        siteName: s.siteName,
        siteDescription: s.siteDescription,
        version: s.updatedAt ?? 0,
        hasLogo: client.hasSiteLogo,
        hasIconAssets: client.hasSiteIcon,
        settingsJson: client,
      };
    }),
    auth: "plugin",
    match: "prefix",
  });

  // Agent avatar HTTP route. The runtime's `agents.list` RPC used to
  // embed each agent's avatar.webp as an inline base64 data URL, which
  // broke the connection for tenants with many agents (see G1 fork patch
  // in player-one/src/gateway/session-utils.ts). agents.list now returns a
  // URL pointing at this route instead, and the UI lazy-loads each
  // avatar on demand via a normal <img> fetch.
  const agentAvatarHttpHandler = createAgentAvatarHttpHandler({ stateDir, logger: api.logger });
  api.registerHttpRoute({
    path: "/__avatars__",
    handler: agentAvatarHttpHandler,
    auth: "plugin",
    match: "prefix",
  });

  // Spare avatar-pool HTTP route. Serves a bundled pool image by slug from
  // plugin/assets/avatar-pool/<slug>.webp, so the Forge UI (and avatar_browse's
  // `imageUrl`) can show pool previews without inlining base64 into RPC
  // responses. Slug is whitelisted to kebab-case and the resolved path is
  // prefix-checked against the pool dir to block traversal.
  const avatarPoolHttpHandler = createAvatarPoolHttpHandler({ logger: api.logger });
  api.registerHttpRoute({
    path: "/__avatar-pool__",
    handler: avatarPoolHttpHandler,
    auth: "plugin",
    match: "prefix",
  });

  // A2A agent sharing. `auth: "plugin"` because a PEER reaches this and has no
  // operator token and never will: the route owns its whole denial path, which
  // is the RFC 9421 signature, the configured-origin check and the human
  // pairing behind it. Section 02 adds the protocol path under the same prefix
  // rather than a second registration.
  api.registerHttpRoute({
    path: A2A_HTTP_ROUTE_PREFIX,
    handler: a2aHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  // The protocol endpoint, on a LONGER prefix than the pairing one above so the
  // dispatcher's descending-length order reaches it first. A second
  // registration rather than a branch inside 01's handler: the two routes have
  // different owners and different denial paths, and `registerCoreHttpRoute`
  // keys on the path, so one registration cannot serve both.
  api.registerHttpRoute({
    path: A2A_AGENT_ROUTE_PREFIX,
    handler: a2aProtocolHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  // THE SECOND ADMISSION CLASS, on a third prefix and with no code in common
  // with the one above. A separate registration is the whole of what keeps a
  // paired publication off the open path: the two handlers resolve a
  // publication by different keys -- a signed peer's grant there, a token hash
  // here -- and the URL the caller arrived at is the only discriminant nothing
  // in the request can move. `auth: "plugin"` for the same reason the paired
  // route uses it: an anonymous caller has no operator token and never will.
  api.registerHttpRoute({
    path: A2A_OPEN_ROUTE_PREFIX,
    handler: a2aOpenHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  // The share link (`/__a2a__/join/<token>`, its neutral GET and the signed
  // ask) and the member verbs (`/__a2a__/shares/<shareId>/<verb>`), each on a
  // longer prefix than the pairing one, with its own denial path: a stranger's
  // self-certifying signature on the ask, the roster this instance holds on a
  // verb (planning/shared-documents D1, D3).
  api.registerHttpRoute({
    path: SHARE_JOIN_ROUTE_PREFIX,
    handler: shareJoinHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  api.registerHttpRoute({
    path: SHARE_MEMBER_ROUTE_PREFIX,
    handler: shareMemberHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  // A coding harness (Claude Code, Codex, Cursor) reaches Player One here with its
  // API key (planning/player-one-mcp/README.md). `auth: "plugin"` because the key,
  // not an operator token, is the credential: the handler owns its whole
  // denial path, and loads the MCP server itself only past it.
  api.registerHttpRoute({
    path: MCP_HTTP_PATH,
    handler: mcpHttpHandler,
    auth: "plugin",
    match: "exact",
  });
  // The native side of the protocol, wired where the route is registered
  // because the two halves are one fact: an instance that answers A2A can also
  // make A2A calls, and an instance that can neither should not be claiming it
  // can. `bindA2aSdkTransport` is what `dispatch/remote-execution.ts` finds when
  // it asks whether anything in THIS process can carry a turn, and
  // `admitA2aHostedContext` is what lets a peer's first message open a
  // conversation in a local chat -- without it the route refuses an unknown
  // context, which is right for the return path and means an inbound
  // conversation can never begin. Both are idempotent, which an in-process
  // gateway restart needs.
  bindA2aSdkTransport();
  // And the one callback every "a reply is ready" address points at. The
  // addresses are durable rows in the webhook system and the callback is in
  // memory, so it is armed wherever the transport that answers it is bound.
  installA2aReplyPokeCallback();
  // The peer's cancel has to reach the run, and the run is the embedded
  // runner's. It is passed in from here rather than imported inside the A2A
  // feature because the agent execution graph must not follow the protocol
  // route into every process that merely answers one.
  const stopLocalTurn = (localSessionKey: string): boolean => {
    const sessionId = loadSessionEntry(localSessionKey).entry?.sessionId;
    return sessionId ? abortEmbeddedPiRun(sessionId) : false;
  };
  // The PAIRED route alone is given the files a hosted conversation has on
  // offer, so an agent's reply can carry them; the open route below is not,
  // and a public link's stream therefore carries none by construction.
  configureA2aProtocolRoute({
    admitContext: admitA2aHostedContext,
    // The team room's door: a first message carrying an invite's token lands in
    // the invited chat, or is refused. The paired route alone, because only a
    // grant holder may join; the open route has no grant of its own to bring.
    joinChat: admitA2aChatJoin,
    stopLocalTurn,
    offeredFiles: a2aOfferedFilesFor,
  });
  // THIS LINE IS WHAT LIGHTS THE PUBLIC LINKS. Until it ran, the open route
  // admitted a token, stripped the body and answered `not_implemented`. With
  // it, a stranger's message on a link somebody opened becomes a turn of that
  // link's sandboxed agent. The same two native halves as the paired route: a
  // visitor's first message opens a hosted chat, and a visitor's cancel stops
  // the turn in it. `a2a/open/route.test.ts` pins that this is the ONE caller.
  configureA2aOpenRoute({ admitContext: admitA2aHostedContext, stopLocalTurn });
  // File transfer between two instances. This builds the ONE instance transfer
  // component of the process, A2A's ports first and every registered consumer's
  // routed to it (the backup move, joined just above it), and hands its handler
  // to the `/__files__/xfer_` dispatch in `agents/tools/serve-file.ts`, which
  // answers a retryable 503 until then. It returns at once: the component needs
  // this instance's own peer id at construction, and that is an async read this
  // function must not wait for. Idempotent like its neighbours, for the same
  // in-process restart.
  installBackupMove();
  // Sharing (planning/shared-documents): the sweep, presence, and the share
  // files consumer, registered before the transfer component is built below.
  installSharing();
  installA2aInstanceTransfer();
  // The move's signed listing: where a move's offers travel, since the component
  // delivers files and never offers. `auth: "plugin"` because the move code's
  // signature, not an operator token, is the credential.
  api.registerHttpRoute({
    path: BACKUP_MOVE_LISTING_ROUTE_PATH,
    handler: backupMoveListingHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
}

type ContainedAvatar = { kind: "open"; handle: FileHandle } | { kind: "escape" } | { kind: "missing" };

/**
 * Open an avatar file only when it lies inside the workspace, and hand back
 * the open handle, so the file read is the file checked. The handle is opened
 * first and its file compared with the one the real path names: a path
 * swapped for a link elsewhere between the two is refused, and one swapped
 * after the check is still read as the checked file.
 */
async function openContainedAvatar(workspaceRoot: string, candidate: string): Promise<ContainedAvatar> {
  let handle: FileHandle;
  try {
    // Non-blocking: a named pipe opens at once and is refused as not a file.
    handle = await fs.open(candidate, AVATAR_OPEN_FLAGS);
  } catch {
    return { kind: "missing" };
  }
  try {
    const [realWorkspace, realFile] = await Promise.all([fs.realpath(workspaceRoot), fs.realpath(candidate)]);
    if (realFile !== realWorkspace && !realFile.startsWith(realWorkspace + nodePath.sep)) {
      await handle.close();
      return { kind: "escape" };
    }
    const [opened, checked] = await Promise.all([handle.stat(), fs.stat(realFile)]);
    if (opened.dev !== checked.dev || opened.ino !== checked.ino) {
      await handle.close();
      return { kind: "escape" };
    }
    if (!opened.isFile()) {
      await handle.close();
      return { kind: "missing" };
    }
    return { kind: "open", handle };
  } catch {
    await handle.close();
    return { kind: "missing" };
  }
}

/** The re-encoded image read through an open handle, or null when it does not decode. Closes the handle. */
async function loadOpenedAvatar(handle: FileHandle): Promise<AgentAvatarHttpImage | null> {
  try {
    return await loadAgentAvatarHttpImage(handle);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * The `/__avatars__/<agentId>` handler, and its `/__avatar-pool__/<slug>` sibling
 * below. Both are factories over their two closure captures rather than
 * closures inside the registrar, so a test can drive the real handler over a
 * real file and read the served status and headers back. The cache contract
 * these routes implement (#659) is a wire contract with the URL builder in
 * `session-utils`, and only an end-to-end pin proves the two agree.
 */
export function createAgentAvatarHttpHandler(deps: { stateDir: string; logger: { warn: (message: string) => void } }) {
  return async (req: any, res: any) => {
    // The prefix is read without sign-in, for <img> tags and for services
    // such as Slack that fetch an agent's face. Anything that is not a read
    // (a project avatar upload) needs the operator's sign-in. A CORS preflight
    // carries no credentials and changes nothing.
    const method = String(req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && !authorizesOperatorWrite(req)) {
      res.writeHead(401, { "Content-Type": "text/plain", "WWW-Authenticate": "Bearer" });
      res.end("unauthorized");
      return;
    }
    try {
      if (await handleProjectAvatarHttpRequest(deps, req, res)) {
        return;
      }
      // An agent another instance shared with us, whose picture this instance
      // imported and keeps (`a2a/profile/avatar-store.ts`). Before the agent-id
      // shape below, because its path has two segments and would otherwise
      // 404 -- the same reason the project avatars are checked first.
      if (await handleA2aSharedAvatarRequest(req, res)) {
        return;
      }
      // A picture the web tools found and the runtime fetched and keeps
      // (`web-pictures/store.ts`), so a card can draw it from this origin.
      // Two segments, so before the agent-id shape.
      if (await handleWebPictureRequest(req, res)) {
        return;
      }
      // The generated face for an agent nobody has a picture of
      // (`agents/generated-avatar.ts`): two segments too, so before the
      // agent-id shape.
      if (handleGeneratedAvatarRequest(req, res)) {
        return;
      }
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      // Path shape: /__avatars__/<agentId>
      const match = parsedUrl.pathname.match(/^\/__avatars__\/([^/]+)\/?$/);
      if (!match) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      let agentId: string;
      try {
        agentId = decodeURIComponent(match[1] ?? "");
      } catch {
        // Malformed percent-encoding is a bad request, not a server error.
        agentId = "";
      }
      // The id becomes a folder under the state dir below, and this route is
      // public. Anything that is not exactly an agent id (an encoded `../`, a
      // separator, surrounding space) never reaches a path:
      // `%2E%2E%2Fworkspace-x` would read an agent.json an agent can write in
      // its own workspace, naming any folder and file to serve.
      if (!agentId || agentId !== agentId.trim() || !isValidAgentId(agentId)) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("bad agent id");
        return;
      }
      // Resolve workspace dir and join with the configured avatar filename
      // from 1p.json. Default to 'avatar.webp' if not specified.
      //
      // Use the runtime's explicit config override or captured stateDir first.
      // Retain the historical HOME copy as a read-only fallback so a failed
      // one-time reconciliation cannot make existing avatars disappear.
      const playerOneHome = getConfigHome();
      const configCandidates = [process.env.PLAYER_ONE_CONFIG_PATH?.trim() || nodePath.join(deps.stateDir, "1p.json")];
      const homeConfig = nodePath.join(playerOneHome, "1p.json");
      if (homeConfig !== configCandidates[0]) {
        configCandidates.push(homeConfig);
      }
      let avatarFilename = "avatar.webp";
      let workspaceDir: string | undefined;
      // Files-only agent storage (the default since 2026-06): the agent's
      // registration lives at <stateDir>/agents/<id>/agent.json. Read it
      // directly off the captured stateDir param FIRST — composeAgentsIntoConfig
      // resolves the agents dir through the module-global getStateDir(), which
      // in this handler's serving realm can fall back to ~/.1p and miss
      // every file-backed agent (seen live on k8s tenants: /data/state/agents
      // holds the files while ~/.1p/agents is a stale empty tree, so
      // every avatar 404'd). The param is resolved once at boot from the
      // gateway runtime and is the reliable root; this read also picks up a
      // custom identity.avatar filename that a compose miss would drop.
      try {
        const raw = await fs.readFile(nodePath.join(deps.stateDir, "agents", agentId, "agent.json"), "utf-8");
        const entry = (JSON.parse(raw) as { agent?: Record<string, any> })?.agent;
        if (entry) {
          if (typeof entry.workspace === "string" && entry.workspace) {
            workspaceDir = entry.workspace;
          }
          const configured = typeof entry.identity?.avatar === "string" ? entry.identity.avatar.trim() : "";
          if (configured) {
            avatarFilename = configured;
          }
        }
      } catch {
        /* no registration file (legacy array mode) — use the config read below */
      }
      if (!workspaceDir) {
        for (const configPath of configCandidates) {
          try {
            const config = composeAgentsIntoConfig(JSON.parse(await fs.readFile(configPath, "utf-8")));
            const agent = (config?.agents?.list ?? []).find(
              (a: any) => a?.id === agentId || (a?.default && agentId === "main"),
            );
            if (!agent) {
              continue;
            }
            if (agent.workspace) {
              workspaceDir = agent.workspace;
            }
            const configured = typeof agent.identity?.avatar === "string" ? agent.identity.avatar.trim() : "";
            if (configured) {
              avatarFilename = configured;
            }
            if (workspaceDir) {
              break;
            }
          } catch {
            /* try next candidate */
          }
        }
      }

      // Fallback for "core" agents (engram, etc.) that aren't in
      // 1p.json::agents.list. They live at
      // {stateDir}/agents/<id>/profile.json with an `avatarAsset` field
      // pointing to a file inside the plugin's assets/avatars/ dir
      // (registered in agent-provision.ts). Serve that file directly.
      if (!workspaceDir) {
        try {
          const profilePath = nodePath.join(deps.stateDir, "agents", agentId, "profile.json");
          const profile = JSON.parse(await fs.readFile(profilePath, "utf-8"));
          const asset = typeof profile?.avatarAsset === "string" ? profile.avatarAsset.trim() : "";
          if (asset) {
            const assetPath = nodePath.resolve(resolveAvatarAssetsDir(), asset);
            const assetsRoot = nodePath.resolve(resolveAvatarAssetsDir());
            if (assetPath.startsWith(assetsRoot + nodePath.sep)) {
              try {
                const asset = await loadAgentAvatarHttpImage(assetPath);
                const cacheHeaders = resolveAvatarCacheHeaders({
                  requestedVersion: parsedUrl.searchParams.get(AVATAR_VERSION_PARAM),
                  modifiedMs: asset.modifiedMs,
                  size: asset.sourceSize,
                });
                if (
                  isAvatarNotModified({
                    headers: req.headers,
                    etag: cacheHeaders.ETag,
                    modifiedMs: asset.modifiedMs,
                  })
                ) {
                  res.writeHead(304, cacheHeaders);
                  res.end();
                  return;
                }
                res.writeHead(200, {
                  "Content-Type": asset.contentType,
                  "Content-Length": asset.data.length,
                  "X-Content-Type-Options": "nosniff",
                  ...cacheHeaders,
                });
                res.end(asset.data);
                return;
              } catch {
                /* asset not on disk, continue to default workspace fallback */
              }
            }
          }
        } catch {
          /* no per-agent profile, continue */
        }
      }

      if (!workspaceDir) {
        // HOME-relative on purpose: agent workspaces live under
        // $HOME/.1p/workspaces even when PLAYER_ONE_STATE_DIR points
        // elsewhere (k8s /data/state) — the provisioner writes avatar.webp
        // there (agent-provision copyAvatarToWorkspace) and the runtime
        // resolves workspaces from HOME, never the state dir. Joining
        // stateDir here pointed at /data/state/workspaces (empty on k8s)
        // and 404'd every agent whose registration lookup missed.
        workspaceDir = resolveWorkspaceDir(agentId);
      }
      // Guard against path traversal: the resolved avatar path must be
      // inside the workspace directory.
      const avatarPath = nodePath.resolve(workspaceDir, avatarFilename);
      const workspaceRoot = nodePath.resolve(workspaceDir);
      if (!avatarPath.startsWith(workspaceRoot + nodePath.sep) && avatarPath !== workspaceRoot) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("invalid avatar path");
        return;
      }
      const configured = await openContainedAvatar(workspaceRoot, avatarPath);
      if (configured.kind === "escape") {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("invalid avatar path");
        return;
      }
      // The configured file when it decodes as an image, else the workspace's
      // avatar.webp; only ever the re-encoded image, never a file's own bytes.
      let image = configured.kind === "open" ? await loadOpenedAvatar(configured.handle) : null;
      const fallbackPath = nodePath.resolve(workspaceDir, "avatar.webp");
      if (!image && fallbackPath !== avatarPath) {
        const fallback = await openContainedAvatar(workspaceRoot, fallbackPath);
        image = fallback.kind === "open" ? await loadOpenedAvatar(fallback.handle) : null;
      }
      if (!image) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("avatar not found");
        return;
      }
      // The URL that reaches here is fingerprinted by the avatar's mtime
      // (session-utils' buildAgentAvatarUrl), so a request whose `v` still
      // matches the file on disk can never be served different bytes and is
      // answered immutably. Anything else -- no `v`, a stale one, or the
      // fallback avatar -- keeps the short life it had and gains the validators
      // that turn its next refetch into a 304 (#659).
      const cacheHeaders = resolveAvatarCacheHeaders({
        requestedVersion: parsedUrl.searchParams.get(AVATAR_VERSION_PARAM),
        modifiedMs: image.modifiedMs,
        size: image.sourceSize,
      });
      if (
        isAvatarNotModified({
          headers: req.headers,
          etag: cacheHeaders.ETag,
          modifiedMs: image.modifiedMs,
        })
      ) {
        res.writeHead(304, cacheHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": image.contentType,
        "Content-Length": image.data.length,
        // The type is the one this route decided (PNG, or a picture's own by
        // its magic bytes); a browser must not second-guess it.
        "X-Content-Type-Options": "nosniff",
        ...cacheHeaders,
      });
      res.end(image.data);
    } catch (err) {
      deps.logger.warn(`[__avatars__] handler error: ${err instanceof Error ? err.message : String(err)}`);
      try {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("server error");
      } catch {
        /* ignore */
      }
    }
  };
}

export function createAvatarPoolHttpHandler(deps: { logger: { warn: (message: string) => void } }) {
  return async (req: any, res: any) => {
    try {
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      // Path shape: /__avatar-pool__/<slug>[.webp]
      const match = parsedUrl.pathname.match(/^\/__avatar-pool__\/([a-z0-9][a-z0-9-]*)(?:\.webp)?\/?$/);
      if (!match) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      const slug = match[1] ?? "";
      const poolRoot = nodePath.resolve(resolveAvatarPoolDir());
      const filePath = nodePath.resolve(poolRoot, `${slug}.webp`);
      if (!filePath.startsWith(poolRoot + nodePath.sep)) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("invalid slug");
        return;
      }
      let data: Buffer;
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(filePath);
        data = await fs.readFile(filePath);
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("avatar not found");
        return;
      }
      // Pool images are bundled and unfingerprinted: they change only with a
      // deploy, so the day-long life stays and the validators are what stop the
      // next expiry costing a whole body (#659).
      const cacheHeaders = resolveAvatarCacheHeaders({
        requestedVersion: parsedUrl.searchParams.get(AVATAR_VERSION_PARAM),
        modifiedMs: stat.mtimeMs,
        size: stat.size,
        revalidateCacheControl: AVATAR_POOL_CACHE_CONTROL,
      });
      if (
        isAvatarNotModified({
          headers: req.headers,
          etag: cacheHeaders.ETag,
          modifiedMs: stat.mtimeMs,
        })
      ) {
        res.writeHead(304, cacheHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "image/webp",
        "Content-Length": data.length,
        ...cacheHeaders,
      });
      res.end(data);
    } catch (err) {
      deps.logger.warn(`[__avatar-pool__] handler error: ${err instanceof Error ? err.message : String(err)}`);
      try {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("server error");
      } catch {
        /* ignore */
      }
    }
  };
}
