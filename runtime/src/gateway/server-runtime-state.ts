import type { IncomingMessage, Server as HttpServer } from "node:http";
import { WebSocketServer } from "ws";
import { getAppCredentialStore } from "../apps/app-credential.js";
import { type CanvasHostHandler, createCanvasHostHandler } from "../canvas-host/server.js";
import { CANVAS_HOST_PATH } from "../canvas-host/surface.js";
import type { CliDeps } from "../cli/deps.js";
import { resolveCanonicalGatewayDeviceIdentity } from "../infra/canonical-gateway-device.js";
import { rotateDeviceToken, setPlatformDeviceTokensUnretired } from "../infra/device-pairing.js";
import { retireAllPlatformDeviceTokens } from "../infra/platform-device-binding.js";
import { markStartupDegraded } from "../infra/startup-degraded.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginRegistry } from "../plugins/registry.js";
import {
  pinActivePluginHttpRouteRegistry,
  pinGatewayPluginToolRegistry,
  releasePinnedGatewayPluginToolRegistry,
  releasePinnedPluginHttpRouteRegistry,
  resolveActivePluginHttpRouteRegistry,
} from "../plugins/runtime.js";
import type { RuntimeEnv } from "../runtime.js";
import { closeAppConnectionsWhenEnded } from "./app-connections.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type ResolvedGatewayAuth } from "./auth.js";
import type { ChatAbortControllerEntry } from "./chat-abort.js";
import type { ControlUiRootState } from "./control-ui.js";
import { endDeviceAccess, recordDeviceAccessEnded } from "./device-access-endings.js";
import type { HooksConfigResolved } from "./hooks.js";
import { getBearerToken } from "./http-utils.js";
import { isLoopbackHost, resolveGatewayListenHosts } from "./net.js";
import { resolvePlatformDeviceSignIn } from "./platform-device-sign-in.js";
import { setProcessPlatformTokenVerifier } from "./platform-token-process.js";
import { createPlayerOneAuthHttpHandler } from "./player-one-auth-http.js";
import {
  LOGIN_THROTTLE_MODE_ENV,
  createDeviceExchangeThrottle,
  createLoginThrottle,
  parseLoginThrottleMode,
  resolveLoginClient,
} from "./player-one-auth-login-throttle.js";
import { getProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import { createPlayerOneOidcClientFromVault } from "./player-one-oidc.js";
import {
  createGatewayBroadcaster,
  type GatewayBroadcastFn,
  type GatewayBroadcastToConnIdsFn,
} from "./server-broadcast.js";
import { type ChatRunEntry, createChatRunState, createToolEventRecipientRegistry } from "./server-chat.js";
import { MAX_PREAUTH_PAYLOAD_BYTES } from "./server-constants.js";
import {
  attachGatewayUpgradeHandler,
  createPlayerOneCompatibilityHttpServer,
  createGatewayHttpServer,
  type ConnectionRequestHandler,
  type HookClientIpConfig,
} from "./server-http.js";
import type { DedupeEntry } from "./server-shared.js";
import { createGatewayHooksRequestHandler } from "./server/hooks.js";
import { listenGatewayHttpServer } from "./server/http-listen.js";
import {
  createGatewayPluginRequestHandler,
  shouldEnforceGatewayAuthForPluginPath,
  type PluginRoutePathContext,
} from "./server/plugins-http.js";
import type { ReadinessChecker } from "./server/readiness.js";
import type { GatewayTlsRuntime } from "./server/tls.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import { resolveGatewayWsPerMessageDeflate } from "./ws-compression.js";

function firstEnvironmentValue(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) {
      return value;
    }
  }
  return undefined;
}

function parseCompatibilityPort(...names: string[]): number | undefined {
  const raw = firstEnvironmentValue(...names);
  if (!raw) {
    return undefined;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid Player One compatibility port: ${raw}`);
  }
  return port;
}

/**
 * The close reason a browser reads as "no credential left, go to the login
 * page" (`forceLoginNoCredential` in `ui/src/gateway/client.ts`: code 1008 and
 * a reason in the "token expired" family). Not the "device revoked" family,
 * which would make the browser throw its identity away as well.
 */
export const PLATFORM_SESSION_ENDED_CLOSE_REASON = "token expired: platform sign-in ended";

export async function createGatewayRuntimeState(params: {
  cfg: import("../config/config.js").PlayerOneConfig;
  bindHost: string;
  port: number;
  controlUiEnabled: boolean;
  controlUiBasePath: string;
  controlUiRoot?: ControlUiRootState;
  openAiChatCompletionsEnabled: boolean;
  openAiChatCompletionsConfig?: import("../config/types.gateway.js").GatewayHttpChatCompletionsConfig;
  openResponsesEnabled: boolean;
  openResponsesConfig?: import("../config/types.gateway.js").GatewayHttpResponsesConfig;
  protocolProxyEnabled: boolean;
  protocolProxyConfig?: import("../config/types.gateway.js").GatewayHttpProxyConfig;
  strictTransportSecurityHeader?: string;
  resolvedAuth: ResolvedGatewayAuth;
  /** Optional rate limiter for auth brute-force protection. */
  rateLimiter?: AuthRateLimiter;
  gatewayTls?: GatewayTlsRuntime;
  hooksConfig: () => HooksConfigResolved | null;
  handleConnectionRequest?: ConnectionRequestHandler;
  createConnectionRequestHandler?: (
    authorizeOperatorSession: (req: IncomingMessage) => Promise<boolean>,
  ) => ConnectionRequestHandler;
  getHookClientIpConfig: () => HookClientIpConfig;
  pluginRegistry: PluginRegistry;
  deps: CliDeps;
  canvasRuntime: RuntimeEnv;
  canvasHostEnabled: boolean;
  allowCanvasHostInTests?: boolean;
  logCanvas: { info: (msg: string) => void; warn: (msg: string) => void };
  log: { info: (msg: string) => void; warn: (msg: string) => void };
  logHooks: ReturnType<typeof createSubsystemLogger>;
  logPlugins: ReturnType<typeof createSubsystemLogger>;
  getReadiness?: ReadinessChecker;
}): Promise<{
  canvasHost: CanvasHostHandler | null;
  releasePluginRouteRegistry: () => void;
  httpServer: HttpServer;
  httpServers: HttpServer[];
  httpBindHosts: string[];
  wss: WebSocketServer;
  clients: Set<GatewayWsClient>;
  broadcast: GatewayBroadcastFn;
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  agentRunSeq: Map<string, number>;
  dedupe: Map<string, DedupeEntry>;
  chatRunState: ReturnType<typeof createChatRunState>;
  chatRunBuffers: Map<string, string>;
  chatDeltaSentAt: Map<string, number>;
  chatDeltaLastBroadcastLen: Map<string, number>;
  addChatRun: (sessionId: string, entry: ChatRunEntry) => void;
  removeChatRun: (sessionId: string, clientRunId: string, sessionKey?: string) => ChatRunEntry | undefined;
  chatAbortControllers: Map<string, ChatAbortControllerEntry>;
  toolEventRecipients: ReturnType<typeof createToolEventRecipientRegistry>;
}> {
  pinActivePluginHttpRouteRegistry(params.pluginRegistry);
  pinGatewayPluginToolRegistry(params.pluginRegistry);
  try {
    let canvasHost: CanvasHostHandler | null = null;
    if (params.canvasHostEnabled) {
      try {
        const handler = await createCanvasHostHandler({
          runtime: params.canvasRuntime,
          rootDir: params.cfg.canvasHost?.root,
          basePath: CANVAS_HOST_PATH,
          allowInTests: params.allowCanvasHostInTests,
          liveReload: params.cfg.canvasHost?.liveReload,
        });
        if (handler.rootDir) {
          canvasHost = handler;
          params.logCanvas.info(
            `canvas host mounted at http://${params.bindHost}:${params.port}${CANVAS_HOST_PATH}/ (root ${handler.rootDir})`,
          );
        }
      } catch (err) {
        params.logCanvas.warn(`canvas host failed to start: ${String(err)}`);
      }
    }

    const clients = new Set<GatewayWsClient>();
    const { broadcast, broadcastToConnIds } = createGatewayBroadcaster({ clients });
    // An Arc app's sockets close the moment its credential ends (`app-connections.ts`).
    const unsubscribeAppSessions = closeAppConnectionsWhenEnded(clients);

    const handleHooksRequest = createGatewayHooksRequestHandler({
      deps: params.deps,
      getHooksConfig: params.hooksConfig,
      getClientIpConfig: params.getHookClientIpConfig,
      bindHost: params.bindHost,
      port: params.port,
      logHooks: params.logHooks,
    });

    const handlePluginRequest = createGatewayPluginRequestHandler({
      registry: params.pluginRegistry,
      log: params.logPlugins,
    });
    const playerOneAuthService = await getProcessPlayerOneAuthService();
    // Sign in with Player One, when configured (with the client secret in
    // Vault custody or the environment). Null keeps the password form; the
    // auth service made the same reading when deciding whether to seed a user.
    const playerOneOidc = await createPlayerOneOidcClientFromVault();
    // The same client checks the instance tokens devices signed in to the platform connect with, while
    // `gateway.auth.platformDeviceSignIn` lets it: by default whenever sign-in with Player One is configured. Without
    // a check (self-hosted Arc, or the owner turned it off) the gateway refuses them and devices pair the old way.
    const platformDeviceSignIn = resolvePlatformDeviceSignIn({
      configured: params.cfg.gateway?.auth?.platformDeviceSignIn,
      playerOneSignIn: Boolean(playerOneOidc),
    });
    if (platformDeviceSignIn.unavailable) {
      params.log.warn(
        "gateway: gateway.auth.platformDeviceSignIn is on but sign-in with Player One is not configured, so devices pair the old way",
      );
    }
    setProcessPlatformTokenVerifier(platformDeviceSignIn.enabled ? playerOneOidc : null);
    // No connection is live yet, so no such device's token may still open an HTTP route or a node connection (contract v1.1).
    // Before the listeners open, so a device connecting at once is handed a token this does not then rotate away. It
    // runs with the setting off too: a record bound to a platform device keeps no working token across a restart.
    try {
      const retired = await retireAllPlatformDeviceTokens();
      setPlatformDeviceTokensUnretired(false);
      if (retired > 0) {
        params.log.info(`gateway: retired the device tokens of ${retired} devices signed in to the platform`);
      }
    } catch (err) {
      setPlatformDeviceTokensUnretired(true);
      markStartupDegraded({ code: "CREDENTIAL_UNRESOLVED", message: "Platform device tokens not retired at startup" });
      params.log.warn(`gateway: retiring platform devices' tokens failed: ${String(err)}`);
    }
    // A platform-backed session that ended without a sign-out leaves the
    // browser holding a device token that still carries its connection. Rotate
    // that token, so a reconnect with it fails without denylisting the
    // identity, then cut the live sockets with the reason the page maps to its
    // login screen; signing in again pairs the same device id afresh.
    const unsubscribePlatformSessionEnded = playerOneAuthService.onPlatformSessionEnded(
      async ({ deviceId, userId, reason }) => {
        params.log.info(
          `gateway: platform sign-in ended for user ${userId} on device ${deviceId ?? "(none)"} (${reason})`,
        );
        if (!deviceId) {
          return;
        }
        // The apps that device's page opened end with its sign-in, and their sockets close (`app-connections.ts`).
        getAppCredentialStore().revokeForDevice(deviceId);
        recordDeviceAccessEnded(deviceId);
        try {
          const rotated = await rotateDeviceToken({ deviceId, role: "operator" });
          if (!rotated.ok) {
            params.log.info(`gateway: no operator token to rotate for device ${deviceId} (${rotated.reason})`);
          }
        } catch (err) {
          params.log.warn(`gateway: device token rotation failed for device ${deviceId}: ${String(err)}`);
        }
        recordDeviceAccessEnded(deviceId);
        for (const gatewayClient of clients) {
          if (gatewayClient.connect.device?.id === deviceId) {
            try {
              gatewayClient.socket.close(1008, PLATFORM_SESSION_ENDED_CLOSE_REASON);
            } catch {
              /* ignore */
            }
          }
        }
      },
    );
    const unsubscribeDeviceAccessEnded = playerOneAuthService.onDeviceAccessEnded((event) =>
      endDeviceAccess(event, { clients, log: params.log }),
    );
    const platformSessionRefresh = playerOneOidc
      ? playerOneAuthService.startPlatformSessionRefresh({ refresh: (token) => playerOneOidc.refresh(token) })
      : null;
    const loginThrottleMode = parseLoginThrottleMode(firstEnvironmentValue(LOGIN_THROTTLE_MODE_ENV));
    let loginAccountHashSecret: string | undefined;
    try {
      loginAccountHashSecret = resolveCanonicalGatewayDeviceIdentity().privateKeyPem;
    } catch {
      // Fall back to a per-process random key inside createLoginThrottle.
    }
    const handlePlayerOnePublicRequest = createPlayerOneAuthHttpHandler({
      service: playerOneAuthService,
      // The sign-in throttle counts per visitor, so it reads the address the
      // same way the hooks do: through the gateway's trusted proxies.
      resolveLoginClient: (req) => resolveLoginClient(req, params.getHookClientIpConfig()),
      loginThrottle: createLoginThrottle({
        mode: loginThrottleMode,
        accountHashSecret: loginAccountHashSecret,
      }),
      deviceExchangeThrottle: createDeviceExchangeThrottle({
        mode: loginThrottleMode,
      }),
      oidc: playerOneOidc,
      platformDeviceSignIn: platformDeviceSignIn.enabled,
    });
    const handlePlayerOneInternalRequest = createPlayerOneAuthHttpHandler({
      service: playerOneAuthService,
      oidc: playerOneOidc,
      platformDeviceSignIn: platformDeviceSignIn.enabled,
      allowInternal: true,
      internalSecret:
        firstEnvironmentValue("PLAYER_ONE_INTERNAL_SECRET", "SIDECAR_INTERNAL_SECRET", "Sidecar__InternalSecret") ?? "",
      internalSecretHeaderName: firstEnvironmentValue(
        "PLAYER_ONE_INTERNAL_SECRET_HEADER",
        "Sidecar__InternalSecretHeaderName",
      ),
    });
    const shouldEnforcePluginGatewayAuth = (pathContext: PluginRoutePathContext): boolean => {
      return shouldEnforceGatewayAuthForPluginPath(
        resolveActivePluginHttpRouteRegistry(params.pluginRegistry),
        pathContext,
      );
    };

    const authorizeConnectionOperatorSession = async (req: IncomingMessage): Promise<boolean> => {
      const token = getBearerToken(req); // secret-scan-ok: runtime request bearer token
      if (!token) {
        return false;
      }
      if (playerOneAuthService.validateToken(token)) {
        return true;
      }
      const ipConfig = params.getHookClientIpConfig();
      const authResult = await authorizeHttpGatewayConnect({
        auth: { ...params.resolvedAuth, allowTailscale: false },
        connectAuth: { token, password: token },
        req,
        trustedProxies: ipConfig.trustedProxies,
        allowRealIpFallback: ipConfig.allowRealIpFallback,
        rateLimiter: params.rateLimiter,
        allowPlatformCaller: false,
        allowGatewayAuth: true,
      });
      return authResult.ok && authResult.method !== "api-key" && authResult.method !== "platform-caller";
    };
    const handleConnectionRequest =
      params.createConnectionRequestHandler?.(authorizeConnectionOperatorSession) ?? params.handleConnectionRequest;

    const bindHosts = await resolveGatewayListenHosts(params.bindHost);
    if (!isLoopbackHost(params.bindHost)) {
      params.log.warn(
        "⚠️  Gateway is binding to a non-loopback address. " +
          "Ensure authentication is configured before exposing to public networks.",
      );
    }
    const httpServers: HttpServer[] = [];
    const httpBindHosts: string[] = [];
    for (const host of bindHosts) {
      const httpServer = createGatewayHttpServer({
        canvasHost,
        clients,
        controlUiEnabled: params.controlUiEnabled,
        controlUiBasePath: params.controlUiBasePath,
        controlUiRoot: params.controlUiRoot,
        openAiChatCompletionsEnabled: params.openAiChatCompletionsEnabled,
        openAiChatCompletionsConfig: params.openAiChatCompletionsConfig,
        openResponsesEnabled: params.openResponsesEnabled,
        openResponsesConfig: params.openResponsesConfig,
        protocolProxyEnabled: params.protocolProxyEnabled,
        protocolProxyConfig: params.protocolProxyConfig,
        strictTransportSecurityHeader: params.strictTransportSecurityHeader,
        handlePlayerOneRequest: handlePlayerOnePublicRequest,
        handleConnectionRequest,
        handleHooksRequest,
        handlePluginRequest,
        shouldEnforcePluginGatewayAuth,
        resolvedAuth: params.resolvedAuth,
        rateLimiter: params.rateLimiter,
        getReadiness: params.getReadiness,
        tlsOptions: params.gatewayTls?.enabled ? params.gatewayTls.tlsOptions : undefined,
      });
      try {
        await listenGatewayHttpServer({
          httpServer,
          bindHost: host,
          port: params.port,
        });
        httpServers.push(httpServer);
        httpBindHosts.push(host);
      } catch (err) {
        if (host === bindHosts[0]) {
          throw err;
        }
        params.log.warn(`gateway: failed to bind loopback alias ${host}:${params.port} (${String(err)})`);
      }
    }
    const httpServer = httpServers[0];
    if (!httpServer) {
      throw new Error("Gateway HTTP server failed to start");
    }
    // Shutdown closes every listener (server-close.ts), and the primary one
    // closing is the signal this state is being torn down: the refresh loop
    // stops with it, and the ended hook stops cutting sockets nobody holds.
    httpServer.once("close", () => {
      platformSessionRefresh?.stop();
      setProcessPlatformTokenVerifier(null);
      unsubscribePlatformSessionEnded();
      unsubscribeDeviceAccessEnded();
      // App credentials live in memory for this gateway's life only; an in-process restart ends them too.
      getAppCredentialStore().revokeAll();
      unsubscribeAppSessions();
    });

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_PREAUTH_PAYLOAD_BYTES,
      perMessageDeflate: resolveGatewayWsPerMessageDeflate(),
    });
    for (const server of httpServers) {
      attachGatewayUpgradeHandler({
        httpServer: server,
        wss,
        canvasHost,
        clients,
        resolvedAuth: params.resolvedAuth,
        rateLimiter: params.rateLimiter,
      });
    }

    const compatibilityPublicPort = parseCompatibilityPort("PLAYER_ONE_COMPAT_PUBLIC_PORT", "Sidecar__PublicPort");
    const compatibilityInternalPort = parseCompatibilityPort(
      "PLAYER_ONE_COMPAT_INTERNAL_PORT",
      "Sidecar__InternalPort",
    );
    if (compatibilityPublicPort && compatibilityInternalPort && compatibilityPublicPort === compatibilityInternalPort) {
      throw new Error("Player One public and internal compatibility ports must be different");
    }

    const startCompatibilityServer = async (options: { port: number; host: string; internal: boolean }) => {
      if (options.port === params.port) {
        if (options.internal) {
          throw new Error("Player One internal compatibility port must differ from the gateway port");
        }
        params.log.warn(`gateway: skipped duplicate Player One public compatibility port ${options.port}`);
        return;
      }
      const server = createPlayerOneCompatibilityHttpServer({
        handlePlayerOneRequest: options.internal ? handlePlayerOneInternalRequest : handlePlayerOnePublicRequest,
        handlePluginRequest: options.internal ? handlePluginRequest : undefined,
        allowPushGatewayKey: !options.internal,
      });
      await listenGatewayHttpServer({
        httpServer: server,
        bindHost: options.host,
        port: options.port,
      });
      httpServers.push(server);
      params.log.info(
        `gateway: Player One ${options.internal ? "internal" : "public"} compatibility listener on ${options.host}:${options.port}`,
      );
    };

    if (compatibilityPublicPort) {
      await startCompatibilityServer({
        port: compatibilityPublicPort,
        host: firstEnvironmentValue("PLAYER_ONE_COMPAT_PUBLIC_HOST") ?? "0.0.0.0",
        internal: false,
      });
    }
    if (compatibilityInternalPort) {
      await startCompatibilityServer({
        port: compatibilityInternalPort,
        host: firstEnvironmentValue("PLAYER_ONE_COMPAT_INTERNAL_HOST") ?? "127.0.0.1",
        internal: true,
      });
    }

    const agentRunSeq = new Map<string, number>();
    const dedupe = new Map<string, DedupeEntry>();
    const chatRunState = createChatRunState();
    const chatRunRegistry = chatRunState.registry;
    const chatRunBuffers = chatRunState.buffers;
    const chatDeltaSentAt = chatRunState.deltaSentAt;
    const chatDeltaLastBroadcastLen = chatRunState.deltaLastBroadcastLen;
    const addChatRun = chatRunRegistry.add;
    const removeChatRun = chatRunRegistry.remove;
    const chatAbortControllers = new Map<string, ChatAbortControllerEntry>();
    const toolEventRecipients = createToolEventRecipientRegistry();

    return {
      canvasHost,
      releasePluginRouteRegistry: () => {
        releasePinnedPluginHttpRouteRegistry(params.pluginRegistry);
        releasePinnedGatewayPluginToolRegistry();
      },
      httpServer,
      httpServers,
      httpBindHosts,
      wss,
      clients,
      broadcast,
      broadcastToConnIds,
      agentRunSeq,
      dedupe,
      chatRunState,
      chatRunBuffers,
      chatDeltaSentAt,
      chatDeltaLastBroadcastLen,
      addChatRun,
      removeChatRun,
      chatAbortControllers,
      toolEventRecipients,
    };
  } catch (err) {
    releasePinnedPluginHttpRouteRegistry(params.pluginRegistry);
    releasePinnedGatewayPluginToolRegistry(params.pluginRegistry);
    throw err;
  }
}
