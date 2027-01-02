import * as fs from "fs/promises";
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
import { handleA2aSharedAvatarRequest } from "../../a2a/profile/avatar-route.js";
import { bindA2aSdkTransport } from "../../a2a/transport/bind.js";
import {
  AVATAR_POOL_CACHE_CONTROL,
  AVATAR_VERSION_PARAM,
  isAvatarNotModified,
  resolveAvatarCacheHeaders,
} from "../../agents/avatar-cache.js";
import { serveAgentAvatarToOutside } from "../../agents/avatar-outside.js";
import { handleGeneratedAvatarRequest } from "../../agents/generated-avatar.js";
import { abortEmbeddedPiRun } from "../../agents/pi-embedded-runner/runs.js";
import {
  listDiscoverableProviderSnapshots,
  refreshProviderDiscoveryNow,
} from "../../agents/providers/discovery-cache.js";
import { providersStoreRevision } from "../../agents/providers/store.js";
import {
  getHostAppRuntime,
  initHostSite,
  launchHostApp,
  listHostApps,
  reconcileHostApps,
} from "../../agents/tools/host-site.js";
import { serveFileHttpHandler } from "../../agents/tools/serve-file.js";
import { APP_INSTALL_ROUTE, createAppInstallHttpHandler } from "../../apps/app-install.js";
import { installBackupMove } from "../../backup/move/consumer.js";
import { BACKUP_MOVE_LISTING_ROUTE_PATH, backupMoveListingHttpHandler } from "../../backup/move/listing-route.js";
import { isRestoreHoldActive } from "../../backup/restore-hold-marker.js";
import { createBrandingHttpHandler } from "../../branding/http-handler.js";
import { readBrandingIndex } from "../../branding/materialise.js";
import { resolveAvatarPoolDir } from "../../canon/avatar-assets.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { isOperatorNoticeCoolingDown, notifyOpenChat } from "../../channels/operator/registry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { mcpHttpHandler } from "../../mcp-server/http-route.js";
import { MCP_HTTP_PATH } from "../../mcp-server/path.js";
import { registerPlayerOneAdminCompatibilityRoute } from "../../platform/player-one-admin/compat-http.js";
import { readSiteSettings, toClientSettings } from "../../platform/site-settings.js";
import { registerCoreHttpRoute } from "../../plugins/core-registrations.js";
import { registerHostAppsBridge, registerHostAppsOperatorBridge } from "../../plugins/host-apps-bridge.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import { configureProjectAvatarStorage, handleProjectAvatarHttpRequest } from "../../projects/avatars.js";
import { isValidAgentId } from "../../routing/session-key.js";
import { SHARE_JOIN_ROUTE_PREFIX, shareJoinHttpHandler } from "../../sharing/http/join-route.js";
import { SHARE_MEMBER_ROUTE_PREFIX, shareMemberHttpHandler } from "../../sharing/http/member-route.js";
import { installSharing } from "../../sharing/install.js";
import { readonlyHttpHandler } from "../../sharing/readonly/route.js";
import { READONLY_ROUTE_PREFIX } from "../../sharing/readonly/types.js";
import { handleChatPictureRequest } from "../../sidebar/chat-picture-route.js";
import { handleWebPictureRequest } from "../../web-pictures/route.js";
import { setContentHostHandler } from "../content-origin.js";
import { createHostAppsOperatorBridge } from "../host-apps-operator.js";
import { setRouterHostHandler } from "../router-origin.js";
import { createRouterPanelHttpHandler } from "../router-panel/proxy.js";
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
 *     Project images, cached project icons and the images of chats' own
 *     pictures share this hosted-asset route.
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
  // Expose the single supervisor, registry, discovery cache, and operator bell
  // to trusted operator extensions through the leaf `plugin-sdk/host-apps` seam.
  // Default boot autostart runs later in `server.impl.ts`, right after operator
  // pre-listen tasks (skipped when an operator extension claims it).
  registerHostAppsBridge({
    listHostApps,
    launchHostApp,
    reconcileHostApps,
    getHostAppRuntime,
    isRestoreHoldActive,
    getProvidersRevision: providersStoreRevision,
    listDiscoverableProviders: listDiscoverableProviderSnapshots,
    refreshProviderDiscoveryNow: (opts) => refreshProviderDiscoveryNow(opts),
    notifyOperator: async (params) => {
      try {
        if (params.dedupeKey && isOperatorNoticeCoolingDown(params.dedupeKey, params.message ?? params.prompt)) {
          return;
        }
        await notifyOpenChat({
          message: params.message,
          prompt: params.prompt,
          // An add-on speaks for the installation, not a project, so its notice is in every project's Inbox.
          source: { kind: "system", installationWide: true },
          buttonLabel: params.buttonLabel,
          dedupeKey: params.dedupeKey,
          urgency: "normal",
        });
      } catch (err) {
        api.logger.warn(`[host_site] operator notice failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });
  // The operator-only calls on the same seam (T-992c9b4b8aec): each checks its caller is an operator extension's api.
  registerHostAppsOperatorBridge(createHostAppsOperatorBridge());
  api.registerHttpRoute({
    path: "/__files__",
    handler: serveFileHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  // The same handler answers `/__files__/` on the content host, the only path
  // that host serves (gateway/content-origin.ts).
  setContentHostHandler(serveFileHttpHandler);
  // The router management UI is answered ONLY on the dedicated router host
  // (gateway/router-origin.ts, A-1128-06 Step 4), never on the UI or content host.
  setRouterHostHandler(createRouterPanelHttpHandler());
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

  // One of Arc's own apps installed as an app of its own (A-1124-17): its web manifest and icon, which a browser loads
  // without the bearer token, as it does Arc's own under `/__branding__` (`apps/app-install.ts`).
  api.registerHttpRoute({
    path: APP_INSTALL_ROUTE,
    handler: createAppInstallHttpHandler(),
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
  // verb (private-repo/1p/plans/shared-documents/ D1, D3).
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
  // A read-only copy of a chat (`/__a2a__/read/<token>`): a page anybody with
  // the link reads, on a longer prefix than the pairing one, under `/__a2a__`
  // because every front door already sends that to the gateway. `auth:
  // "plugin"` because a reader has no operator token, and the route reads no
  // cookie or header of one: it serves the copy's snapshot and nothing else.
  api.registerHttpRoute({
    path: READONLY_ROUTE_PREFIX,
    handler: readonlyHttpHandler,
    auth: "plugin",
    match: "prefix",
  });
  // A coding harness (Claude Code, Codex, Cursor) reaches Player One here with its
  // API key (private-repo/1p/plans/easy-mcp/PLAN.md). `auth: "plugin"` because the key,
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
  // Sharing (private-repo/1p/plans/shared-documents/): the sweep, presence, and the share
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
      // The image of a chat's own picture (`sidebar/chat-picture-route.ts`). Two
      // segments, so before the agent-id shape.
      if (await handleChatPictureRequest(req, res)) {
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
      // This route is public, and an id once named a folder here: anything
      // that is not exactly an agent id (an encoded `../`, a separator,
      // surrounding space) is refused before it is looked up at all.
      if (!agentId || agentId !== agentId.trim() || !isValidAgentId(agentId)) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("bad agent id");
        return;
      }
      // The agent's picture is the file under its contact card's own key in
      // the shared store (`agents/identity-avatar.ts`, operator ruling
      // 2026-10-27), re-encoded when it was written. Nothing in the agent's
      // workspace is read or served: an agent can write any file there.
      //
      // THIS ROUTE IS THE OUTSIDE'S: the UI draws the card's own path
      // (`/__avatars__/shared/<key>`, the full-size file), and what asks here is
      // a peer or a service such as Slack, answered at the size they always got.
      await serveAgentAvatarToOutside(req, res, agentId);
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
