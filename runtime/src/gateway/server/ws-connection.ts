import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocket, type WebSocketServer } from "ws";
import { resolveCanvasHostUrl } from "../../infra/canvas-host-url.js";
import { markDevicePairingDisconnected } from "../../infra/device-pairing.js";
import { retirePlatformDeviceToken } from "../../infra/platform-device-binding.js";
import { upsertPresence } from "../../infra/system-presence.js";
import {
  closeWsConnectionStats,
  countWsFrameOut,
  openWsConnectionStats,
  recordWsFlush,
  recordWsSend,
} from "../../infra/ws-metrics.js";
import type { createSubsystemLogger } from "../../logging/subsystem.js";
import { safeEqualSecret } from "../../security/secret-equal.js";
import { truncateUtf16Safe } from "../../utils.js";
import { isWebchatClient } from "../../utils/message-channel.js";
import { closeDictationSessionsForConn } from "../../voice/dictation/sessions.js";
import type { AuthRateLimiter } from "../auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "../auth.js";
import { isDirectLoopbackRequest, isLoopbackAddress } from "../net.js";
import { teardownNodeConnection } from "../node-connection-teardown.js";
import { closeRetiresPlatformDeviceToken } from "../platform-token-connection.js";
import { getHandshakeTimeoutMs, getLoopbackHandshakeTimeoutMs } from "../server-constants.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "../server-methods/types.js";
import { formatError } from "../server-utils.js";
import { logWs } from "../ws-log.js";
import { getHealthVersion, incrementPresenceVersion } from "./health-state.js";
import { broadcastPresenceSnapshot } from "./presence-events.js";
import {
  formatWsClientClosedLine,
  formatWsClientConnectedLine,
  sanitizeLogValue,
  type WsClientLogFields,
} from "./ws-connection-log.js";
import { attachGatewayWsMessageHandler, type WsOriginCheckMetrics } from "./ws-connection/message-handler.js";
import type { GatewayWsClient } from "./ws-types.js";

type SubsystemLogger = ReturnType<typeof createSubsystemLogger>;

export type GatewayWsSharedHandlerParams = {
  wss: WebSocketServer;
  clients: Set<GatewayWsClient>;
  port: number;
  gatewayHost?: string;
  canvasHostEnabled: boolean;
  canvasHostServerPort?: number;
  resolvedAuth: ResolvedGatewayAuth;
  /** Optional rate limiter for auth brute-force protection. */
  rateLimiter?: AuthRateLimiter;
  /** Browser-origin fallback limiter (loopback is never exempt). */
  browserRateLimiter?: AuthRateLimiter;
  gatewayMethods: string[];
  events: string[];
};

export type AttachGatewayWsConnectionHandlerParams = GatewayWsSharedHandlerParams & {
  logGateway: SubsystemLogger;
  logHealth: SubsystemLogger;
  logWsControl: SubsystemLogger;
  extraHandlers: GatewayRequestHandlers;
  broadcast: (
    event: string,
    payload: unknown,
    opts?: {
      dropIfSlow?: boolean;
      stateVersion?: { presence?: number; health?: number };
    },
  ) => void;
  buildRequestContext: () => GatewayRequestContext;
};

/**
 * Whether an incoming WebSocket HTTP upgrade qualifies for the longer loopback
 * handshake window: a direct loopback connection presenting the gateway's own
 * auth token in `Authorization: Bearer <token>`.
 *
 * The header is never logged and NEVER grants access — `connect` frame auth in
 * `ws-connection/message-handler.ts` still decides authorization.
 */
export function isLoopbackGatewayTokenUpgrade(params: {
  upgradeReq: IncomingMessage;
  resolvedAuth: ResolvedGatewayAuth;
}): boolean {
  if (params.resolvedAuth.mode !== "token" || !params.resolvedAuth.token) {
    return false;
  }
  // Not `isLocalDirectRequest`: with a loopback reverse proxy in
  // `gateway.trustedProxies` it reads every direct loopback socket as not
  // local (it fails closed for auth), which kept in-process clients short.
  if (!isDirectLoopbackRequest(params.upgradeReq)) {
    return false;
  }
  const rawAuth = params.upgradeReq.headers.authorization;
  const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
  if (typeof authHeader !== "string") {
    return false;
  }
  const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
  const presentedToken = match?.[1]?.trim(); // secret-scan-ok: parses incoming upgrade header, not a literal
  if (!presentedToken) {
    return false;
  }
  return safeEqualSecret(presentedToken, params.resolvedAuth.token);
}

export function attachGatewayWsConnectionHandler(params: AttachGatewayWsConnectionHandlerParams) {
  const {
    wss,
    clients,
    port,
    gatewayHost,
    canvasHostEnabled,
    canvasHostServerPort,
    resolvedAuth,
    rateLimiter,
    browserRateLimiter,
    gatewayMethods,
    events,
    logGateway,
    logHealth,
    logWsControl,
    extraHandlers,
    broadcast,
    buildRequestContext,
  } = params;
  const originCheckMetrics: WsOriginCheckMetrics = { hostHeaderFallbackAccepted: 0 };

  wss.on("connection", (socket, upgradeReq) => {
    let client: GatewayWsClient | null = null;
    let closed = false;
    const openedAt = Date.now();
    const connId = randomUUID();
    const remoteAddr = (socket as WebSocket & { _socket?: { remoteAddress?: string } })._socket?.remoteAddress;
    const headerValue = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
    const requestHost = headerValue(upgradeReq.headers.host);
    const requestOrigin = headerValue(upgradeReq.headers.origin);
    const requestUserAgent = headerValue(upgradeReq.headers["user-agent"]);
    const forwardedFor = headerValue(upgradeReq.headers["x-forwarded-for"]);
    const realIp = headerValue(upgradeReq.headers["x-real-ip"]);

    const canvasHostPortForWs = canvasHostServerPort ?? (canvasHostEnabled ? port : undefined);
    const canvasHostOverride =
      gatewayHost && gatewayHost !== "0.0.0.0" && gatewayHost !== "::" ? gatewayHost : undefined;
    const canvasHostUrl = resolveCanvasHostUrl({
      canvasPort: canvasHostPortForWs,
      hostOverride: canvasHostServerPort ? canvasHostOverride : undefined,
      requestHost: upgradeReq.headers.host,
      forwardedProto: upgradeReq.headers["x-forwarded-proto"],
      localAddress: upgradeReq.socket?.localAddress,
    });

    logWs("in", "open", { connId, remoteAddr });
    let handshakeState: "pending" | "connected" | "failed" = "pending";
    let closeCause: string | undefined;
    let closeMeta: Record<string, unknown> = {};
    let lastFrameType: string | undefined;
    let lastFrameMethod: string | undefined;
    let lastFrameId: string | undefined;

    const setCloseCause = (cause: string, meta?: Record<string, unknown>) => {
      if (!closeCause) {
        closeCause = cause;
      }
      if (meta && Object.keys(meta).length > 0) {
        closeMeta = { ...closeMeta, ...meta };
      }
    };

    const setLastFrameMeta = (meta: { type?: string; method?: string; id?: string }) => {
      if (meta.type || meta.method || meta.id) {
        lastFrameType = meta.type ?? lastFrameType;
        lastFrameMethod = meta.method ?? lastFrameMethod;
        lastFrameId = meta.id ?? lastFrameId;
      }
    };

    // Allocated once per connection; null past the tracking cap.
    const wsStats = openWsConnectionStats(connId, "pending");

    // `method` is set for a response, and times it: serialization plus the hand
    // to `ws` on every send, and to the write callback on one send in
    // FLUSH_SAMPLE_EVERY (ws-metrics.ts says why only one).
    // The recorders each sit in their own try: a throw in a measurement must
    // never skip the send itself.
    const send = (obj: unknown, method?: string) => {
      const startedAt = performance.now();
      let sampleFlush = false;
      try {
        const frame = JSON.stringify(obj);
        try {
          // Every frame counts toward the connection; only a response times its flush.
          sampleFlush = countWsFrameOut(wsStats, frame.length, socket.bufferedAmount) && method !== undefined;
        } catch {
          sampleFlush = false;
        }
        if (method !== undefined && sampleFlush) {
          const handedAt = performance.now();
          socket.send(frame, () => {
            try {
              recordWsFlush(method, performance.now() - handedAt);
            } catch {
              /* a measurement only */
            }
          });
        } else {
          socket.send(frame);
        }
      } catch {
        /* ignore */
      }
      if (method !== undefined) {
        try {
          recordWsSend(method, performance.now() - startedAt);
        } catch {
          /* a measurement only */
        }
      }
    };

    const connectNonce = randomUUID();
    send({
      type: "event",
      event: "connect.challenge",
      payload: { nonce: connectNonce, ts: Date.now() },
    });

    const close = (code = 1000, reason?: string) => {
      if (closed) {
        return;
      }
      closed = true;
      clearTimeout(handshakeTimer);
      if (client) {
        clients.delete(client);
      }
      try {
        socket.close(code, reason);
      } catch {
        /* ignore */
      }
    };

    // A client-initiated close transitions `socket.readyState` to `CLOSING` as soon
    // as the server reads the WebSocket close frame, before TCP teardown fires the
    // server socket's `close` event and sets `closed = true`.
    const isSocketClosed = () =>
      closed || socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED;

    socket.once("error", (err) => {
      logWsControl.warn(`error conn=${connId} remote=${remoteAddr ?? "?"}: ${formatError(err)}`);
      close();
    });

    // Who is on this connection, for its connect and close lines: no address, no token.
    const clientLogFields = (connected: GatewayWsClient): WsClientLogFields => ({
      connId,
      webchat: isWebchatClient(connected.connect.client),
      clientId: connected.connect.client?.id,
      displayName: connected.connect.client?.displayName,
      mode: connected.connect.client?.mode,
      version: connected.connect.client?.version,
      platform: connected.connect.client?.platform,
      role: connected.connect.role,
      deviceId: connected.connect.device?.id,
      userAgent: requestUserAgent,
      origin: requestOrigin,
    });

    const isNoisySwiftPmHelperClose = (userAgent: string | undefined, remote: string | undefined) =>
      Boolean(userAgent?.toLowerCase().includes("swiftpm-testing-helper") && isLoopbackAddress(remote));

    socket.once("close", (code, reason) => {
      closeWsConnectionStats(wsStats);
      const durationMs = Date.now() - openedAt;
      const logForwardedFor = sanitizeLogValue(forwardedFor);
      const logOrigin = sanitizeLogValue(requestOrigin);
      const logHost = sanitizeLogValue(requestHost);
      const logUserAgent = sanitizeLogValue(requestUserAgent);
      const logReason = sanitizeLogValue(reason?.toString());
      const closeContext = {
        cause: closeCause,
        handshake: handshakeState,
        durationMs,
        lastFrameType,
        lastFrameMethod,
        lastFrameId,
        host: logHost,
        origin: logOrigin,
        userAgent: logUserAgent,
        forwardedFor: logForwardedFor,
        ...closeMeta,
      };
      if (!client) {
        const logFn = isNoisySwiftPmHelperClose(requestUserAgent, remoteAddr) ? logWsControl.debug : logWsControl.warn;
        logFn(
          `closed before connect conn=${connId} remote=${remoteAddr ?? "?"} fwd=${logForwardedFor || "n/a"} origin=${logOrigin || "n/a"} host=${logHost || "n/a"} ua=${logUserAgent || "n/a"} code=${code ?? "n/a"} reason=${logReason || "n/a"}`,
          closeContext,
        );
      }
      if (client) {
        logWsControl.info(
          formatWsClientClosedLine({
            ...clientLogFields(client),
            code,
            reason: reason?.toString(),
            durationMs,
            cause: closeCause,
          }),
        );
      }
      if (client?.presenceKey) {
        const stillPresent = [...clients].some(
          (other) => other !== client && other.presenceKey === client?.presenceKey,
        );
        if (!stillPresent) {
          upsertPresence(client.presenceKey, { reason: "disconnect" });
          broadcastPresenceSnapshot({ broadcast, incrementPresenceVersion, getHealthVersion });
        }
      }
      // When this computer's connection ended, as the gateway watched it happen,
      // so an offline Devices row can say how long it has been rather than only
      // when it last arrived. A reconnecting computer's OLD socket closes after
      // the new one opened, and stamping then would date a device that is
      // sitting there connected: another live connection under the same device
      // id means this close is a superseded socket and says nothing.
      const closingDeviceId = client?.connect?.device?.id;
      if (closingDeviceId) {
        const stillConnected = [...clients].some(
          (other) => other !== client && other.connect.device?.id === closingDeviceId,
        );
        if (!stillConnected) {
          void markDevicePairingDisconnected(closingDeviceId).catch((err) => {
            logWsControl.warn(`failed to record last disconnect for ${closingDeviceId}: ${formatError(err)}`);
          });
        }
      }
      // A device signed in to the platform holds its device tokens only while it is here on an instance token: each role's
      // dies with its last connection in that role (contract v1.1, `platform-device-binding.ts`).
      const retiringRole = client && closingDeviceId ? closeRetiresPlatformDeviceToken(client, clients) : null;
      if (closingDeviceId && retiringRole) {
        void retirePlatformDeviceToken(closingDeviceId, undefined, retiringRole).catch((err) => {
          logWsControl.warn(`failed to retire the device token of ${closingDeviceId}: ${formatError(err)}`);
        });
      }
      const context = buildRequestContext();
      context.unsubscribeAllSessionEvents(connId);
      closeDictationSessionsForConn(connId);
      if (client?.connect?.role === "node") {
        teardownNodeConnection({
          connId,
          nodeRegistry: context.nodeRegistry,
          nodeUnsubscribeAll: context.nodeUnsubscribeAll,
        });
      }
      logWs("out", "close", {
        connId,
        code,
        reason: logReason,
        durationMs,
        cause: closeCause,
        handshake: handshakeState,
        lastFrameType,
        lastFrameMethod,
        lastFrameId,
      });
      close();
    });

    const handshakeTimeoutMs = isLoopbackGatewayTokenUpgrade({ upgradeReq, resolvedAuth })
      ? getLoopbackHandshakeTimeoutMs()
      : getHandshakeTimeoutMs();
    const handshakeTimer = setTimeout(() => {
      if (!client) {
        handshakeState = "failed";
        setCloseCause("handshake-timeout", {
          handshakeMs: Date.now() - openedAt,
        });
        logWsControl.warn(`handshake timeout conn=${connId} remote=${remoteAddr ?? "?"} after=${handshakeTimeoutMs}ms`);
        // Say why on the wire. The close frame reaches the client as the reason
        // text on its "gateway closed (1000)" error, and an empty reason is how
        // the 0.3.231 boot's two refused loopback connects reached the log as a
        // cause-free "gateway connect failed" (delta-231 abnormality A2).
        close(1000, "handshake timeout");
      }
    }, handshakeTimeoutMs);

    attachGatewayWsMessageHandler({
      socket,
      upgradeReq,
      connId,
      remoteAddr,
      forwardedFor,
      realIp,
      requestHost,
      requestOrigin,
      requestUserAgent,
      canvasHostUrl,
      connectNonce,
      resolvedAuth,
      rateLimiter,
      browserRateLimiter,
      gatewayMethods,
      events,
      extraHandlers,
      buildRequestContext,
      send,
      close,
      isClosed: isSocketClosed,
      hasLivePresenceKey: (key) => [...clients].some((other) => other.presenceKey === key),
      clearHandshakeTimer: () => clearTimeout(handshakeTimer),
      getClient: () => client,
      setClient: (next) => {
        if (isSocketClosed() || client !== null) {
          return false;
        }
        client = next;
        clients.add(next);
        logWsControl.info(formatWsClientConnectedLine(clientLogFields(next)));
        if (wsStats) {
          wsStats.client = truncateUtf16Safe(next.connect.client?.id ?? "unknown", 64);
          next.wsStats = wsStats;
        }
        return true;
      },
      setHandshakeState: (next) => {
        handshakeState = next;
      },
      setCloseCause,
      setLastFrameMeta,
      originCheckMetrics,
      logGateway,
      logHealth,
      logWsControl,
    });
  });
}
