import type { Server as HttpServer } from "node:http";
import { WebSocketServer } from "ws";
import { type CanvasHostHandler, createCanvasHostHandler } from "../canvas-host/server.js";
import { CANVAS_HOST_PATH } from "../canvas-host/surface.js";
import type { CliDeps } from "../cli/deps.js";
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
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import type { ChatAbortControllerEntry } from "./chat-abort.js";
import type { ControlUiRootState } from "./control-ui.js";
import { createEasyAuthHttpHandler } from "./easy-auth-http.js";
import { createEasyAuthService, type EasyAuthService } from "./easy-auth-service.js";
import type { HooksConfigResolved } from "./hooks.js";
import { isLoopbackHost, resolveGatewayListenHosts } from "./net.js";
import {
  createGatewayBroadcaster,
  type GatewayBroadcastFn,
  type GatewayBroadcastToConnIdsFn,
} from "./server-broadcast.js";
import {
  type ChatRunEntry,
  createChatRunState,
  createToolEventRecipientRegistry,
} from "./server-chat.js";
import { MAX_PREAUTH_PAYLOAD_BYTES } from "./server-constants.js";
import {
  attachGatewayUpgradeHandler,
  createEasyCompatibilityHttpServer,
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

let processEasyAuthService: Promise<EasyAuthService> | undefined;

function getProcessEasyAuthService(): Promise<EasyAuthService> {
  processEasyAuthService ??= createEasyAuthService();
  return processEasyAuthService;
}

function firstEnvironmentValue(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function parseCompatibilityPort(...names: string[]): number | undefined {
  const raw = firstEnvironmentValue(...names);
  if (!raw) return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid Easy compatibility port: ${raw}`);
  }
  return port;
}

export async function createGatewayRuntimeState(params: {
  cfg: import("../config/config.js").OpenClawConfig;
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
  removeChatRun: (
    sessionId: string,
    clientRunId: string,
    sessionKey?: string,
  ) => ChatRunEntry | undefined;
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
    const easyAuthService = await getProcessEasyAuthService();
    const handleEasyPublicRequest = createEasyAuthHttpHandler({ service: easyAuthService });
    const handleEasyInternalRequest = createEasyAuthHttpHandler({
      service: easyAuthService,
      allowInternal: true,
      internalSecret:
        firstEnvironmentValue(
          "EASY_INTERNAL_SECRET",
          "SIDECAR_INTERNAL_SECRET",
          "Sidecar__InternalSecret",
        ) ?? "",
      internalSecretHeaderName: firstEnvironmentValue(
        "EASY_INTERNAL_SECRET_HEADER",
        "Sidecar__InternalSecretHeaderName",
      ),
    });
    const shouldEnforcePluginGatewayAuth = (pathContext: PluginRoutePathContext): boolean => {
      return shouldEnforceGatewayAuthForPluginPath(
        resolveActivePluginHttpRouteRegistry(params.pluginRegistry),
        pathContext,
      );
    };

    const bindHosts = await resolveGatewayListenHosts(params.bindHost);
    if (!isLoopbackHost(params.bindHost)) {
      params.log.warn(
        "⚠️  Gateway is binding to a non-loopback address. " +
          "Ensure authentication is configured before exposing to public networks.",
      );
    }
    if (params.cfg.gateway?.controlUi?.dangerouslyAllowHostHeaderOriginFallback === true) {
      params.log.warn(
        "⚠️  gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback=true is enabled. " +
          "Host-header origin fallback weakens origin checks and should only be used as break-glass.",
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
        handleEasyRequest: handleEasyPublicRequest,
        handleConnectionRequest: params.handleConnectionRequest,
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
        params.log.warn(
          `gateway: failed to bind loopback alias ${host}:${params.port} (${String(err)})`,
        );
      }
    }
    const httpServer = httpServers[0];
    if (!httpServer) {
      throw new Error("Gateway HTTP server failed to start");
    }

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

    const compatibilityPublicPort = parseCompatibilityPort(
      "EASY_COMPAT_PUBLIC_PORT",
      "Sidecar__PublicPort",
    );
    const compatibilityInternalPort = parseCompatibilityPort(
      "EASY_COMPAT_INTERNAL_PORT",
      "Sidecar__InternalPort",
    );
    if (
      compatibilityPublicPort &&
      compatibilityInternalPort &&
      compatibilityPublicPort === compatibilityInternalPort
    ) {
      throw new Error("Easy public and internal compatibility ports must be different");
    }

    const startCompatibilityServer = async (options: {
      port: number;
      host: string;
      internal: boolean;
    }) => {
      if (options.port === params.port) {
        if (options.internal) {
          throw new Error("Easy internal compatibility port must differ from the gateway port");
        }
        params.log.warn(
          `gateway: skipped duplicate Easy public compatibility port ${options.port}`,
        );
        return;
      }
      const server = createEasyCompatibilityHttpServer({
        handleEasyRequest: options.internal ? handleEasyInternalRequest : handleEasyPublicRequest,
        handlePluginRequest: options.internal ? handlePluginRequest : undefined,
      });
      await listenGatewayHttpServer({
        httpServer: server,
        bindHost: options.host,
        port: options.port,
      });
      httpServers.push(server);
      params.log.info(
        `gateway: Easy ${options.internal ? "internal" : "public"} compatibility listener on ${options.host}:${options.port}`,
      );
    };

    if (compatibilityPublicPort) {
      await startCompatibilityServer({
        port: compatibilityPublicPort,
        host: firstEnvironmentValue("EASY_COMPAT_PUBLIC_HOST") ?? "0.0.0.0",
        internal: false,
      });
    }
    if (compatibilityInternalPort) {
      await startCompatibilityServer({
        port: compatibilityInternalPort,
        host: firstEnvironmentValue("EASY_COMPAT_INTERNAL_HOST") ?? "127.0.0.1",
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
