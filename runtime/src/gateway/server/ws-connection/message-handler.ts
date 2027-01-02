import type { IncomingMessage } from "node:http";
import os from "node:os";
import type { WebSocket } from "ws";
import { getAppCredentialStore } from "../../../apps/app-credential.js";
import { APP_CONNECT_REFUSED_EVT, appsLog } from "../../../apps/apps-log.js";
import { loadConfig } from "../../../config/config.js";
import { resolveControlUiHostHeaderOriginFallback } from "../../../config/gateway-control-ui-defaults.js";
import {
  PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
  isCanonicalGatewayDeviceId,
} from "../../../infra/canonical-gateway-device.js";
import { verifyDeviceBootstrapToken } from "../../../infra/device-bootstrap.js";
import { deriveDeviceIdFromPublicKey, normalizeDevicePublicKeyBase64Url } from "../../../infra/device-identity.js";
import {
  approveDevicePairing,
  ensureDeviceToken,
  getPairedDevice,
  isDeviceRevoked,
  markDevicePairingConnected,
  markDevicePairingDisconnected,
  findPlatformDeviceRecord,
  platformDeviceRevocationId,
  requestDevicePairing,
  type PlatformSignInBinding,
  updatePairedDeviceMetadata,
  verifyDeviceToken,
} from "../../../infra/device-pairing.js";
import type { DeviceSignInMethod } from "../../../infra/device-sign-in-method.js";
import { updatePairedNodeMetadata } from "../../../infra/node-pairing.js";
import type { PlatformDeviceBindingResult } from "../../../infra/platform-device-binding.js";
import { readSidekickModeFromCaps } from "../../../infra/sidekick-mode.js";
import { sidekickComputerName } from "../../../infra/sidekick-node-prompt.js";
import { recordRemoteNodeInfo, refreshRemoteNodeBins } from "../../../infra/skills-remote.js";
import { upsertPresence } from "../../../infra/system-presence.js";
import { loadVoiceWakeConfig } from "../../../infra/voicewake.js";
import { logSafeRequestId, recordWsHandler, shouldLogSlowWsCall } from "../../../infra/ws-metrics.js";
import { rawDataToString } from "../../../infra/ws.js";
import type { createSubsystemLogger } from "../../../logging/subsystem.js";
import { getPlayerOneBuildInfo } from "../../../platform/build-info.js";
import { roleScopesAllow } from "../../../shared/operator-scope-compat.js";
import { isGatewayCliClient, isWebchatClient } from "../../../utils/message-channel.js";
import { resolveRuntimeServiceVersion } from "../../../version.js";
import { AUTH_RATE_LIMIT_SCOPE_PLATFORM_TOKEN, type AuthRateLimiter } from "../../auth-rate-limit.js";
import type { GatewayAuthResult, ResolvedGatewayAuth } from "../../auth.js";
import { isLocalDirectRequest } from "../../auth.js";
import {
  buildCanvasScopedHostUrl,
  CANVAS_CAPABILITY_TTL_MS,
  mintCanvasCapabilityToken,
} from "../../canvas-capability.js";
import { deviceSessionUserId, signInPlatformTokenUser } from "../../connection-user.js";
import {
  SIGN_IN_ENDED_CLOSE_REASON,
  deviceAccessEndedSince,
  deviceAccessMark,
  recordDeviceAccessEnded,
} from "../../device-access-endings.js";
import { normalizeDeviceMetadataForAuth } from "../../device-auth.js";
import { revokeAuthSessionForRemovedDevice, revokeCompanionKeysForRemovedDevice } from "../../device-companion-keys.js";
import {
  normalizeDeviceClientVersion,
  normalizeDeviceHardware,
  normalizeDeviceMachineId,
  resolveDeviceSurface,
} from "../../device-metadata-normalization.js";
import { notifyMachineQuotaNodeConnected } from "../../harness-pool/machine-quota.js";
import {
  authenticateLocalRuntimeGatewayCapability,
  type LocalRuntimeGatewayCapabilityMetadata,
} from "../../local-runtime-capability.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../../method-scopes.js";
import {
  isDirectLoopbackRequest,
  isLocalishHost,
  isLoopbackAddress,
  isTrustedProxyAddress,
  resolveClientIp,
} from "../../net.js";
import { resolveNodeCommandAllowlist } from "../../node-command-policy.js";
import { checkBrowserOrigin } from "../../origin-check.js";
import {
  getPlatformCallerChecker,
  openPlatformCallerConnection,
  type PlatformCallerConnection,
} from "../../platform-caller.js";
import { openPlatformTokenConnection, type PlatformTokenConnection } from "../../platform-token-connection.js";
import { peekProcessPlatformTokenVerifier } from "../../platform-token-process.js";
import {
  PLATFORM_TOKEN_CONNECTED_EVT,
  PLATFORM_TOKEN_EXPIRED_CLOSE_CODE,
  PLATFORM_TOKEN_EXPIRED_CLOSE_REASON,
  PLATFORM_TOKEN_EXPIRED_EVT,
  PLATFORM_TOKEN_REFUSED_EVT,
  platformTokenLog,
} from "../../platform-token.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES, isControlUiClientId } from "../../protocol/client-info.js";
import {
  ConnectErrorDetailCodes,
  resolveDeviceAuthConnectErrorDetailCode,
  resolveAuthConnectErrorDetailCode,
} from "../../protocol/connect-error-details.js";
import {
  type ConnectParams,
  ErrorCodes,
  type ErrorShape,
  errorShape,
  formatValidationErrors,
  PROTOCOL_VERSION,
  type Snapshot,
  validateConnectParams,
  validateRequestFrame,
} from "../../protocol/index.js";
import { resolvePublicOrigin } from "../../public-url.js";
import { parseGatewayRole } from "../../role-policy.js";
import {
  MAX_BUFFERED_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_PREAUTH_PAYLOAD_BYTES,
  TICK_INTERVAL_MS,
} from "../../server-constants.js";
import { handleGatewayRequest } from "../../server-methods.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "../../server-methods/types.js";
import { formatError } from "../../server-utils.js";
import { announceSidekickConnectionChange } from "../../sidekick-mode-entry.js";
import { isStarRequestOwner } from "../../star-request.js";
import { formatForLog, logWs, wsResponseErrorCode } from "../../ws-log.js";
import { truncateCloseReason } from "../close-reason.js";
import {
  buildGatewaySnapshot,
  getHealthVersion,
  getSlimHealthCache,
  incrementPresenceVersion,
  refreshGatewayHealthSnapshot,
} from "../health-state.js";
import type { GatewayWsClient } from "../ws-types.js";
import { appClientInfo, appConnectionMark, resolveAppCredentialConnect } from "./app-credential-connect.js";
import { type ConnectAuthState, resolveConnectAuthDecision, resolveConnectAuthState } from "./auth-context.js";
import { formatGatewayAuthFailureMessage } from "./auth-messages.js";
import {
  evaluateMissingDeviceIdentity,
  isPhoneNodeRoleUpgrade,
  isTrustedProxyControlUiOperatorAuth,
  resolveControlUiAuthPolicy,
  shouldClearUnboundDeviceScopes,
  shouldSkipControlUiPairing,
} from "./connect-policy.js";
import {
  resolveDeviceSignaturePayloadVersion,
  resolveHandshakeBrowserSecurityContext,
  resolveUnauthorizedHandshakeContext,
  shouldAllowSilentLocalPairing,
  shouldSkipBackendSelfPairing,
} from "./handshake-auth-helpers.js";
import { resolveHelloOnboardingSnapshot, scheduleHelloAccountProfileBackfill } from "./hello-onboarding.js";
import { joinPlatformSignIns } from "./platform-sign-in-writes.js";
import {
  buildSoftwareConnectParams,
  platformCallerAuthState,
  platformTokenAuthState,
  platformTokenRefusalResponse,
  resolvePlatformTokenConnect,
  type PlatformTokenConnectRefusal,
} from "./platform-token-connect.js";
import { isUnauthorizedRoleError, UnauthorizedFloodGuard } from "./unauthorized-flood-guard.js";

type SubsystemLogger = ReturnType<typeof createSubsystemLogger>;

const DEVICE_SIGNATURE_SKEW_MS = 2 * 60 * 1000;

function buildLocalRuntimeSnapshot(): Snapshot {
  return {
    presence: [],
    health: {},
    stateVersion: { presence: 0, health: 0 },
    uptimeMs: Math.round(process.uptime() * 1000),
  };
}

export type WsOriginCheckMetrics = {
  hostHeaderFallbackAccepted: number;
};

function resolvePinnedClientMetadata(params: {
  claimedPlatform?: string;
  claimedDeviceFamily?: string;
  pairedPlatform?: string;
  pairedDeviceFamily?: string;
}): {
  platformMismatch: boolean;
  deviceFamilyMismatch: boolean;
  pinnedPlatform?: string;
  pinnedDeviceFamily?: string;
} {
  const claimedPlatform = normalizeDeviceMetadataForAuth(params.claimedPlatform);
  const claimedDeviceFamily = normalizeDeviceMetadataForAuth(params.claimedDeviceFamily);
  const pairedPlatform = normalizeDeviceMetadataForAuth(params.pairedPlatform);
  const pairedDeviceFamily = normalizeDeviceMetadataForAuth(params.pairedDeviceFamily);
  const hasPinnedPlatform = pairedPlatform !== "";
  const hasPinnedDeviceFamily = pairedDeviceFamily !== "";
  const platformMismatch = hasPinnedPlatform && claimedPlatform !== pairedPlatform;
  const deviceFamilyMismatch = hasPinnedDeviceFamily && claimedDeviceFamily !== pairedDeviceFamily;
  return {
    platformMismatch,
    deviceFamilyMismatch,
    pinnedPlatform: hasPinnedPlatform ? params.pairedPlatform : undefined,
    pinnedDeviceFamily: hasPinnedDeviceFamily ? params.pairedDeviceFamily : undefined,
  };
}

/**
 * The name a request's timings are kept under: its method when the gateway
 * serves it, else `unknown`. A client choosing names must not be able to fill
 * the capped method map and push real methods into `other`. The set is built
 * once per method list, not per request or per connection.
 */
const knownMethodSets = new WeakMap<string[], Set<string>>();
function knownMethodName(method: string, gatewayMethods: string[], extraHandlers: GatewayRequestHandlers): string {
  let known = knownMethodSets.get(gatewayMethods);
  if (!known) {
    known = new Set(gatewayMethods);
    knownMethodSets.set(gatewayMethods, known);
  }
  return known.has(method) || Object.hasOwn(extraHandlers, method) ? method : "unknown";
}

export function attachGatewayWsMessageHandler(params: {
  socket: WebSocket;
  upgradeReq: IncomingMessage;
  connId: string;
  remoteAddr?: string;
  forwardedFor?: string;
  realIp?: string;
  requestHost?: string;
  requestOrigin?: string;
  requestUserAgent?: string;
  canvasHostUrl?: string;
  connectNonce: string;
  resolvedAuth: ResolvedGatewayAuth;
  /** Optional rate limiter for auth brute-force protection. */
  rateLimiter?: AuthRateLimiter;
  /** Browser-origin fallback limiter (loopback is never exempt). */
  browserRateLimiter?: AuthRateLimiter;
  gatewayMethods: string[];
  events: string[];
  extraHandlers: GatewayRequestHandlers;
  buildRequestContext: () => GatewayRequestContext;
  /** `method` marks a response, for its timings (`gateway/ws-metrics.ts`). */
  send: (obj: unknown, method?: string) => void;
  close: (code?: number, reason?: string) => void;
  isClosed: () => boolean;
  hasLivePresenceKey?: (key: string) => boolean;
  clearHandshakeTimer: () => void;
  getClient: () => GatewayWsClient | null;
  setClient: (next: GatewayWsClient) => boolean;
  setHandshakeState: (state: "pending" | "connected" | "failed") => void;
  setCloseCause: (cause: string, meta?: Record<string, unknown>) => void;
  setLastFrameMeta: (meta: { type?: string; method?: string; id?: string }) => void;
  originCheckMetrics: WsOriginCheckMetrics;
  logGateway: SubsystemLogger;
  logHealth: SubsystemLogger;
  logWsControl: SubsystemLogger;
}) {
  const {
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
    isClosed,
    hasLivePresenceKey,
    clearHandshakeTimer,
    getClient,
    setClient,
    setHandshakeState,
    setCloseCause,
    setLastFrameMeta,
    originCheckMetrics,
    logGateway,
    logHealth,
    logWsControl,
  } = params;

  const configSnapshot = loadConfig();
  const trustedProxies = configSnapshot.gateway?.trustedProxies ?? [];
  const allowRealIpFallback = configSnapshot.gateway?.allowRealIpFallback === true;
  const clientIp = resolveClientIp({
    remoteAddr,
    forwardedFor,
    realIp,
    trustedProxies,
    allowRealIpFallback,
  });

  // If proxy headers are present but the remote address isn't trusted, don't treat
  // the connection as local. This prevents auth bypass when running behind a reverse
  // proxy without proper configuration - the proxy's loopback connection would otherwise
  // cause all external requests to be treated as trusted local clients.
  const hasProxyHeaders = Boolean(forwardedFor || realIp);
  const remoteIsTrustedProxy = isTrustedProxyAddress(remoteAddr, trustedProxies);
  const hasUntrustedProxyHeaders = hasProxyHeaders && !remoteIsTrustedProxy;
  const hostIsLocalish = isLocalishHost(requestHost);
  const isLocalClient = isLocalDirectRequest(upgradeReq, trustedProxies, allowRealIpFallback);
  // "This socket is a direct loopback connection from this host", read from
  // the socket alone with a loopback Host and no forwarding header at all, so
  // a loopback reverse proxy listed in `gateway.trustedProxies` (which makes
  // `isLocalClient` false for every direct loopback socket) does not shut
  // direct local callers out, while anything that proxy relays carries its
  // forwarding headers and is not read as direct. Auth, identity, presence,
  // and silent device pairing stay on `isLocalClient`.
  const isDirectLoopback = isDirectLoopbackRequest(upgradeReq);
  const isRuntimeSelfConnection = isDirectLoopback;
  const reportedClientIp =
    isLocalClient || hasUntrustedProxyHeaders
      ? undefined
      : clientIp && !isLoopbackAddress(clientIp)
        ? clientIp
        : undefined;

  if (hasUntrustedProxyHeaders) {
    logWsControl.warn(
      "Proxy headers detected from untrusted address. " +
        "Connection will not be treated as local. " +
        "Configure gateway.trustedProxies to restore local client detection behind your proxy.",
    );
  }
  if (!hostIsLocalish && isLoopbackAddress(remoteAddr) && !hasProxyHeaders) {
    logWsControl.warn(
      "Loopback connection with non-local Host header. " +
        "Treating it as remote. If you're behind a reverse proxy, " +
        "set gateway.trustedProxies and forward X-Forwarded-For/X-Real-IP.",
    );
  }

  const isWebchatConnect = (p: ConnectParams | null | undefined) => isWebchatClient(p?.client);
  const unauthorizedFloodGuard = new UnauthorizedFloodGuard();
  let handshakeStarted = false;
  const browserSecurity = resolveHandshakeBrowserSecurityContext({
    requestOrigin,
    clientIp,
    rateLimiter,
    browserRateLimiter,
  });
  const {
    hasBrowserOriginHeader,
    enforceOriginCheckForAnyClient,
    rateLimitClientIp: browserRateLimitClientIp,
    authRateLimiter,
  } = browserSecurity;

  socket.on("message", async (data) => {
    if (isClosed()) {
      return;
    }
    const receivedAt = performance.now();

    const preauthPayloadBytes = !getClient() ? getRawDataByteLength(data) : undefined;
    if (preauthPayloadBytes !== undefined && preauthPayloadBytes > MAX_PREAUTH_PAYLOAD_BYTES) {
      setHandshakeState("failed");
      setCloseCause("preauth-payload-too-large", {
        payloadBytes: preauthPayloadBytes,
        limitBytes: MAX_PREAUTH_PAYLOAD_BYTES,
      });
      close(1009, "preauth payload too large");
      return;
    }

    const text = rawDataToString(data);
    let platformWrites: Awaited<ReturnType<typeof joinPlatformSignIns>> | undefined;
    /** Takes back what a platform sign-in on this frame wrote for its device, unless it is registered. */
    const takeBackPlatformWrites = async () => {
      await platformWrites?.leave().catch((err) => {
        logGateway.warn(`undoing a platform connect failed conn=${connId}: ${formatForLog(err)}`);
      });
    };
    try {
      const parsed = JSON.parse(text);
      const frameType =
        parsed && typeof parsed === "object" && "type" in parsed
          ? typeof (parsed as { type?: unknown }).type === "string"
            ? String((parsed as { type?: unknown }).type)
            : undefined
          : undefined;
      const frameMethod =
        parsed && typeof parsed === "object" && "method" in parsed
          ? typeof (parsed as { method?: unknown }).method === "string"
            ? String((parsed as { method?: unknown }).method)
            : undefined
          : undefined;
      const frameId =
        parsed && typeof parsed === "object" && "id" in parsed
          ? typeof (parsed as { id?: unknown }).id === "string"
            ? String((parsed as { id?: unknown }).id)
            : undefined
          : undefined;
      if (frameType || frameMethod || frameId) {
        setLastFrameMeta({ type: frameType, method: frameMethod, id: frameId });
      }

      const client = getClient();
      if (!client) {
        if (handshakeStarted) {
          setHandshakeState("failed");
          setCloseCause("duplicate-handshake", {
            frameType,
            frameMethod,
            frameId,
          });
          if (validateRequestFrame(parsed)) {
            send({
              type: "res",
              id: parsed.id,
              ok: false,
              error: errorShape(ErrorCodes.INVALID_REQUEST, "handshake already in progress"),
            });
          }
          close(1008, "handshake already in progress");
          return;
        }
        handshakeStarted = true;
        // Handshake must be a normal request:
        // { type:"req", method:"connect", params: ConnectParams }.
        const isRequestFrame = validateRequestFrame(parsed);
        if (!isRequestFrame || parsed.method !== "connect" || !validateConnectParams(parsed.params)) {
          const handshakeError = isRequestFrame
            ? parsed.method === "connect"
              ? `invalid connect params: ${formatValidationErrors(validateConnectParams.errors)}`
              : "invalid handshake: first request must be connect"
            : "invalid request frame";
          setHandshakeState("failed");
          setCloseCause("invalid-handshake", {
            frameType,
            frameMethod,
            frameId,
            handshakeError,
          });
          if (isRequestFrame) {
            const req = parsed;
            send({
              type: "res",
              id: req.id,
              ok: false,
              error: errorShape(ErrorCodes.INVALID_REQUEST, handshakeError),
            });
          } else {
            // Operator-reported symptom: a 30-60 second burst of these
            // failures (every ~1s, ~45 retries) sometimes lands immediately
            // after a long compaction completes (observed 2026-06-04). The
            // existing connection survives; these are ADDITIONAL connections
            // from the same browser whose first frame isn't a valid req frame
            // at all (so we don't reach the "invalid connect params" branch
            // above). Root cause not yet pinned -- candidates: a service
            // worker / second tab opening its own WS; a reconnect-after-
            // long-idle race in the client; a proxy keep-alive probe.
            // To nail it down we'd want to log the first ~200 chars of the
            // raw frame body here (sanitised) so future operators with the
            // symptom can hand us the exact bytes Chrome was sending.
            logWsControl.warn(
              `invalid handshake conn=${connId} remote=${remoteAddr ?? "?"} fwd=${forwardedFor ?? "n/a"} origin=${requestOrigin ?? "n/a"} host=${requestHost ?? "n/a"} ua=${requestUserAgent ?? "n/a"}`,
            );
          }
          const closeReason = truncateCloseReason(handshakeError || "invalid handshake");
          if (isRequestFrame) {
            queueMicrotask(() => close(1008, closeReason));
          } else {
            close(1008, closeReason);
          }
          return;
        }

        const frame = parsed;
        let connectParams = frame.params as ConnectParams;
        // The machine phrase reaches the agent's prompt, so it is cleaned once,
        // here, and every later reader (the pairing record, the node registry,
        // the standing Sidekick line) takes what this left. A phrase that survives
        // nothing is simply absent; the connect itself never fails on it.
        connectParams.client.hardware = normalizeDeviceHardware(connectParams.client.hardware);
        // The machine id is cleaned in the same breath and for the same reason:
        // one place decides what shape it has, and everything downstream
        // compares what this left. A claim that is not the hash shape is simply
        // absent, and the connect never fails on it.
        connectParams.client.machineId = normalizeDeviceMachineId(connectParams.client.machineId);
        const clientLabel = connectParams.client.displayName ?? connectParams.client.id;
        const clientMeta = {
          client: connectParams.client.id,
          clientDisplayName: connectParams.client.displayName,
          mode: connectParams.client.mode,
          version: connectParams.client.version,
        };
        const markHandshakeFailure = (cause: string, meta?: Record<string, unknown>) => {
          setHandshakeState("failed");
          setCloseCause(cause, { ...meta, ...clientMeta });
        };
        const sendHandshakeErrorResponse = (
          code: Parameters<typeof errorShape>[0],
          message: string,
          options?: Parameters<typeof errorShape>[2],
        ) => {
          send({
            type: "res",
            id: frame.id,
            ok: false,
            error: errorShape(code, message, options),
          });
        };

        // protocol negotiation
        const { minProtocol, maxProtocol } = connectParams;
        if (maxProtocol < PROTOCOL_VERSION || minProtocol > PROTOCOL_VERSION) {
          markHandshakeFailure("protocol-mismatch", {
            minProtocol,
            maxProtocol,
            expectedProtocol: PROTOCOL_VERSION,
          });
          logWsControl.warn(
            `protocol mismatch conn=${connId} remote=${remoteAddr ?? "?"} client=${clientLabel} ${connectParams.client.mode} v${connectParams.client.version}`,
          );
          sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, "protocol mismatch", {
            details: { expectedProtocol: PROTOCOL_VERSION },
          });
          close(1002, "protocol mismatch");
          return;
        }

        const localRuntimeCapabilityAuth = authenticateLocalRuntimeGatewayCapability({
          token: connectParams.auth?.token,
          remoteAddress: remoteAddr,
          isDirectConnection: isRuntimeSelfConnection,
        });
        const localRuntimeCapability: LocalRuntimeGatewayCapabilityMetadata | undefined =
          localRuntimeCapabilityAuth.kind === "authenticated" ? localRuntimeCapabilityAuth.capability : undefined;
        if (localRuntimeCapability) {
          connectParams.client = {
            ...connectParams.client,
            id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
            mode: GATEWAY_CLIENT_MODES.BACKEND,
            platform: "local-runtime",
            displayName: undefined,
            deviceFamily: undefined,
            modelIdentifier: undefined,
            hardware: undefined,
            machineId: undefined,
            instanceId: undefined,
          };
          connectParams.device = undefined;
          connectParams.caps = [];
          connectParams.commands = [];
          connectParams.permissions = {};
          connectParams.pathEnv = undefined;
        }

        // An Arc app's own connection (`app-credential-connect.ts`): refused outright when its credential is not
        // live, never tried as another kind of auth. The runtime writes its client, role and scopes; the frame's
        // device, caps and commands are dropped, and the credential is kept only in `internal.app`.
        const appConnect = resolveAppCredentialConnect({
          auth: connectParams.auth,
          requestOrigin,
          sessions: getAppCredentialStore(),
        });
        if (appConnect.kind === "refused") {
          markHandshakeFailure("app-credential-refused", { reason: appConnect.reason });
          appsLog().warn({ evt: APP_CONNECT_REFUSED_EVT, conn: connId, reason: appConnect.reason });
          sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, "app credential refused", {
            details: { code: ConnectErrorDetailCodes.APP_CREDENTIAL_INVALID, reason: appConnect.reason },
          });
          close(1008, "app credential refused");
          return;
        }
        const appSession = appConnect.kind === "authenticated" ? appConnect.record : undefined;
        if (appSession) {
          connectParams.client = appClientInfo(appSession, connectParams.client.version);
          connectParams.device = undefined;
          connectParams.caps = [];
          connectParams.commands = [];
          connectParams.permissions = {};
          connectParams.pathEnv = undefined;
          connectParams.auth = undefined;
        }

        const roleRaw = localRuntimeCapability || appSession ? "operator" : (connectParams.role ?? "operator");
        const role = parseGatewayRole(roleRaw);
        if (!role) {
          markHandshakeFailure("invalid-role", {
            role: roleRaw,
          });
          sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, "invalid role");
          close(1008, "invalid role");
          return;
        }
        // Default-deny: scopes must be explicit. Empty/missing scopes means no permissions.
        // Note: If the client does not present a device identity, we can't bind scopes to a paired
        // device/token, so we will clear scopes after auth to avoid self-declared permissions.
        let scopes =
          localRuntimeCapability || appSession ? [] : Array.isArray(connectParams.scopes) ? connectParams.scopes : [];
        connectParams.role = role;
        connectParams.scopes = scopes;

        let isControlUi = isControlUiClientId(connectParams.client.id);
        let isWebchat = isWebchatConnect(connectParams);
        if (enforceOriginCheckForAnyClient || isControlUi || isWebchat || appSession) {
          const hostHeaderOriginFallbackEnabled = resolveControlUiHostHeaderOriginFallback(
            configSnapshot.gateway?.controlUi,
          );
          const originCheck = checkBrowserOrigin({
            requestHost,
            origin: requestOrigin,
            allowedOrigins: configSnapshot.gateway?.controlUi?.allowedOrigins,
            publicOrigin: resolvePublicOrigin(process.env, () => configSnapshot),
            allowHostHeaderOriginFallback: hostHeaderOriginFallbackEnabled,
            isLocalClient,
            // Read from the socket, not from the auth verdict: a browser on the
            // gateway host is still on the gateway host when the loopback
            // address is also a configured trusted proxy (0.3.206 int-3 N5).
            isLoopbackRemote: isLoopbackAddress(remoteAddr) && !hasProxyHeaders,
          });
          if (!originCheck.ok) {
            const errorMessage =
              "origin not allowed (open the Control UI from the gateway host or allow it in gateway.controlUi.allowedOrigins)";
            markHandshakeFailure("origin-mismatch", {
              origin: requestOrigin ?? "n/a",
              host: requestHost ?? "n/a",
              reason: originCheck.reason,
            });
            sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, errorMessage, {
              details: {
                code: ConnectErrorDetailCodes.CONTROL_UI_ORIGIN_NOT_ALLOWED,
                reason: originCheck.reason,
              },
            });
            close(1008, truncateCloseReason(errorMessage));
            return;
          }
          if (originCheck.matchedBy === "host-header-fallback") {
            originCheckMetrics.hostHeaderFallbackAccepted += 1;
            logWsControl.warn(
              `security warning: websocket origin accepted via Host-header fallback conn=${connId} count=${originCheckMetrics.hostHeaderFallbackAccepted} host=${requestHost ?? "n/a"} origin=${requestOrigin ?? "n/a"}`,
            );
          }
        }

        const deviceRaw = localRuntimeCapability ? undefined : connectParams.device;
        let devicePublicKey: string | null = null;
        let deviceAuthPayloadVersion: "v2" | "v3" | null = null;
        const hasTokenAuth = Boolean(connectParams.auth?.token);
        const hasPasswordAuth = Boolean(connectParams.auth?.password);
        const hasSharedAuth = hasTokenAuth || hasPasswordAuth;
        const controlUiAuthPolicy = resolveControlUiAuthPolicy({
          isControlUi,
          controlUiConfig: configSnapshot.gateway?.controlUi,
          deviceRaw,
        });
        let device = controlUiAuthPolicy.device;

        // A device signed in to the platform (`platform-token-connect.ts`), or software presenting an exchanged token
        // checked by the operator-registered platform caller checker (`platform-caller.ts`): its platform token is the
        // whole of its auth, never tried as another kind of auth.
        const platformTokenVerifier = peekProcessPlatformTokenVerifier();
        const registeredPlatformCallerChecker = getPlatformCallerChecker()?.checker;
        const refusePlatformToken = (
          reason: PlatformTokenConnectRefusal,
          extra?: { detail?: string; retryAfterMs?: number },
        ) => {
          const refusal = platformTokenRefusalResponse(reason);
          markHandshakeFailure("platform-token-refused", { reason });
          platformTokenLog().info({
            evt: PLATFORM_TOKEN_REFUSED_EVT,
            conn: connId,
            reason,
            ...(extra?.detail ? { detail: extra.detail } : {}),
          });
          sendHandshakeErrorResponse(refusal.errorCode, refusal.message, {
            details: { code: refusal.detailCode, reason },
            retryable: refusal.retryable,
            ...(extra?.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
          });
          close(1008, refusal.message);
        };
        const platformTokenRateLimit = authRateLimiter
          ? {
              check: () => authRateLimiter.check(browserRateLimitClientIp, AUTH_RATE_LIMIT_SCOPE_PLATFORM_TOKEN),
              recordFailure: () =>
                authRateLimiter.recordFailure(browserRateLimitClientIp, AUTH_RATE_LIMIT_SCOPE_PLATFORM_TOKEN),
              reset: () => authRateLimiter.reset(browserRateLimitClientIp, AUTH_RATE_LIMIT_SCOPE_PLATFORM_TOKEN),
            }
          : undefined;
        const accessMark = deviceAccessMark();
        const platformConnect = await resolvePlatformTokenConnect({
          auth: connectParams.auth,
          deviceId: device?.id,
          role,
          scopes,
          verifier: platformTokenVerifier,
          platformCallerChecker: registeredPlatformCallerChecker,
          isPlatformDeviceRevoked: (platformDeviceId) => isDeviceRevoked(platformDeviceRevocationId(platformDeviceId)),
          platformDeviceRecord: (platformDeviceId) => findPlatformDeviceRecord(platformDeviceId),
          rateLimit: platformTokenRateLimit,
        });
        if (isClosed()) {
          return;
        }
        if (platformConnect.kind === "refused") {
          refusePlatformToken(platformConnect.reason, platformConnect);
          return;
        }
        if (platformConnect.kind === "software-refused") {
          markHandshakeFailure("platform-token-refused", { reason: platformConnect.reason });
          platformTokenLog().info({
            evt: PLATFORM_TOKEN_REFUSED_EVT,
            conn: connId,
            reason: platformConnect.reason,
          });
          send({
            type: "res",
            id: frame.id,
            ok: false,
            error: platformConnect.error,
          });
          close(1008, truncateCloseReason(platformConnect.error.message));
          return;
        }
        const platformSignIn = platformConnect.kind === "authenticated" ? platformConnect.claims : undefined;
        const softwareConnect =
          platformConnect.kind === "software-authenticated" && registeredPlatformCallerChecker
            ? {
                actor: platformConnect.actor,
                expiresAtMs: platformConnect.expiresAtMs,
                token: platformConnect.token,
                checker: registeredPlatformCallerChecker,
              }
            : undefined;
        if (softwareConnect) {
          // Allow-list only: rebuild `connectParams` from a fresh object so no untrusted frame field
          // (`device`, client id/mode, `caps`, `commands`, `permissions`, `pathEnv`, `instanceId`, etc.)
          // survives onto `client.connect` or any later handshake step (`ensureDeviceToken`, presence, pairing).
          device = undefined;
          connectParams = buildSoftwareConnectParams({
            frame: connectParams,
            actor: softwareConnect.actor,
          });
          scopes = [...(connectParams.scopes ?? [])];
          isControlUi = false;
          isWebchat = false;
        }

        const connectAuthState: ConnectAuthState = appSession
          ? {
              authResult: { ok: true, method: "app-credential" },
              authOk: true,
              authMethod: "app-credential",
              sharedAuthOk: false,
              sharedAuthProvided: false,
            }
          : platformSignIn
            ? platformTokenAuthState()
            : softwareConnect
              ? platformCallerAuthState(softwareConnect.actor)
              : localRuntimeCapability
                ? {
                    authResult: { ok: true, method: "token" },
                    authOk: true,
                    authMethod: "token",
                    sharedAuthOk: true,
                    sharedAuthProvided: true,
                  }
                : localRuntimeCapabilityAuth.kind === "denied"
                  ? {
                      authResult: { ok: false, reason: "token_mismatch" },
                      authOk: false,
                      authMethod: "token",
                      sharedAuthOk: false,
                      sharedAuthProvided: true,
                    }
                  : await resolveConnectAuthState({
                      resolvedAuth,
                      connectAuth: connectParams.auth,
                      hasDeviceIdentity: Boolean(device),
                      req: upgradeReq,
                      trustedProxies,
                      allowRealIpFallback,
                      rateLimiter: authRateLimiter,
                      clientIp: browserRateLimitClientIp,
                    });
        if (isClosed()) {
          return;
        }
        let {
          authResult,
          authOk,
          authMethod,
          sharedAuthOk,
          bootstrapTokenCandidate,
          deviceTokenCandidate,
          deviceTokenCandidateSource,
        } = connectAuthState;
        const rejectUnauthorized = (failedAuth: GatewayAuthResult) => {
          const { authProvided, canRetryWithDeviceToken, recommendedNextStep } = resolveUnauthorizedHandshakeContext({
            connectAuth: connectParams.auth,
            failedAuth,
            hasDeviceIdentity: Boolean(device),
          });
          markHandshakeFailure("unauthorized", {
            authMode: resolvedAuth.mode,
            authProvided,
            authReason: failedAuth.reason,
            allowTailscale: resolvedAuth.allowTailscale,
          });
          logWsControl.warn(
            `unauthorized conn=${connId} remote=${remoteAddr ?? "?"} client=${clientLabel} ${connectParams.client.mode} v${connectParams.client.version} reason=${failedAuth.reason ?? "unknown"}`,
          );
          const authMessage = formatGatewayAuthFailureMessage({
            authMode: resolvedAuth.mode,
            authProvided,
            reason: failedAuth.reason,
            client: connectParams.client,
          });
          sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, authMessage, {
            details: {
              code: resolveAuthConnectErrorDetailCode(failedAuth.reason),
              authReason: failedAuth.reason,
              canRetryWithDeviceToken,
              recommendedNextStep,
            },
          });
          close(1008, truncateCloseReason(authMessage));
        };
        const clearUnboundScopes = () => {
          if (scopes.length > 0) {
            scopes = [];
            connectParams.scopes = scopes;
          }
        };
        const handleMissingDeviceIdentity = (): boolean => {
          const trustedProxyAuthOk = isTrustedProxyControlUiOperatorAuth({
            isControlUi,
            role,
            authMode: resolvedAuth.mode,
            authOk,
            authMethod,
          });
          // Plain-HTTP localhost Control UI (when `allowInsecureAuth` is on)
          // still requires operator role, origin verification, and shared
          // token/password auth (`roleCanSkipDeviceIdentity`). Reading direct
          // loopback from the socket keeps localhost parity behind a loopback
          // trusted proxy while rejecting every proxied request.
          const preserveInsecureLocalControlUiScopes =
            isControlUi &&
            controlUiAuthPolicy.allowInsecureAuthConfigured &&
            isDirectLoopback &&
            (authMethod === "token" || authMethod === "password");
          const decision = evaluateMissingDeviceIdentity({
            hasDeviceIdentity: Boolean(device),
            role,
            isControlUi,
            controlUiAuthPolicy,
            trustedProxyAuthOk,
            sharedAuthOk,
            authOk,
            hasSharedAuth,
            isLocalClient: isDirectLoopback,
          });
          // Shared token/password/trusted-proxy auth can bypass pairing for trusted operators.
          // Device-less clients only keep self-declared scopes on the explicit allowBypass or
          // insecure-local Control UI paths; non-Control-UI device-less clients never retain
          // self-declared scopes.
          if (
            shouldClearUnboundDeviceScopes({
              hasDeviceIdentity: Boolean(device),
              decisionKind: decision.kind,
              allowControlUiBypass: controlUiAuthPolicy.allowBypass,
              preserveInsecureLocalControlUiScopes,
              authMethod,
            })
          ) {
            clearUnboundScopes();
          }
          if (decision.kind === "allow") {
            return true;
          }

          if (decision.kind === "reject-control-ui-insecure-auth") {
            const errorMessage = "control ui requires device identity (use HTTPS or localhost secure context)";
            markHandshakeFailure("control-ui-insecure-auth", {
              insecureAuthConfigured: controlUiAuthPolicy.allowInsecureAuthConfigured,
            });
            sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, errorMessage, {
              details: { code: ConnectErrorDetailCodes.CONTROL_UI_DEVICE_IDENTITY_REQUIRED },
            });
            close(1008, errorMessage);
            return false;
          }

          if (decision.kind === "reject-unauthorized") {
            rejectUnauthorized(authResult);
            return false;
          }

          markHandshakeFailure("device-required");
          sendHandshakeErrorResponse(ErrorCodes.NOT_PAIRED, "device identity required", {
            details: { code: ConnectErrorDetailCodes.DEVICE_IDENTITY_REQUIRED },
          });
          close(1008, "device identity required");
          return false;
        };
        // An app's or software caller's connection has no device by design: its credential is the whole of its auth.
        if (!appSession && !softwareConnect && !handleMissingDeviceIdentity()) {
          return;
        }
        if (device && !softwareConnect) {
          const rejectDeviceAuthInvalid = (reason: string, message: string) => {
            setHandshakeState("failed");
            setCloseCause("device-auth-invalid", {
              reason,
              client: connectParams.client.id,
              deviceId: device.id,
            });
            send({
              type: "res",
              id: frame.id,
              ok: false,
              error: errorShape(ErrorCodes.INVALID_REQUEST, message, {
                details: {
                  code: resolveDeviceAuthConnectErrorDetailCode(reason),
                  reason,
                },
              }),
            });
            close(1008, message);
          };
          const derivedId = deriveDeviceIdFromPublicKey(device.publicKey);
          if (!derivedId || derivedId !== device.id) {
            rejectDeviceAuthInvalid("device-id-mismatch", "device identity mismatch");
            return;
          }
          const signedAt = device.signedAt;
          if (typeof signedAt !== "number" || Math.abs(Date.now() - signedAt) > DEVICE_SIGNATURE_SKEW_MS) {
            rejectDeviceAuthInvalid("device-signature-stale", "device signature expired");
            return;
          }
          const providedNonce = typeof device.nonce === "string" ? device.nonce.trim() : "";
          if (!providedNonce) {
            rejectDeviceAuthInvalid("device-nonce-missing", "device nonce required");
            return;
          }
          if (providedNonce !== connectNonce) {
            rejectDeviceAuthInvalid("device-nonce-mismatch", "device nonce mismatch");
            return;
          }
          const rejectDeviceSignatureInvalid = () =>
            rejectDeviceAuthInvalid("device-signature", "device signature invalid");
          const payloadVersion = resolveDeviceSignaturePayloadVersion({
            device,
            connectParams,
            role,
            scopes,
            signedAtMs: signedAt,
            nonce: providedNonce,
          });
          if (!payloadVersion) {
            rejectDeviceSignatureInvalid();
            return;
          }
          deviceAuthPayloadVersion = payloadVersion;
          devicePublicKey = normalizeDevicePublicKeyBase64Url(device.publicKey);
          if (!devicePublicKey) {
            rejectDeviceAuthInvalid("device-public-key", "device public key invalid");
            return;
          }
        }

        // The person goes into the roster only now that the device's signature and nonce have been checked, so a frame
        // that fails them, or replays a good token under a stale signature, writes nothing.
        if (platformSignIn) {
          // The token and the device's own proof are both good: only now is the address's count of failures cleared.
          platformTokenRateLimit?.reset();
          if (signInPlatformTokenUser(platformSignIn) === null) {
            refusePlatformToken("account-refused");
            return;
          }
        }

        // The person this connect signs the device in as, from the platform's word or the bootstrap token it spends.
        let signedInUserId = platformSignIn?.subject;
        let verifiedSignInMethod: DeviceSignInMethod | undefined = platformSignIn ? "platform-token" : undefined;
        if (!appSession && !platformSignIn && !softwareConnect) {
          ({ authResult, authOk, authMethod } = await resolveConnectAuthDecision({
            state: {
              authResult,
              authOk,
              authMethod,
              sharedAuthOk,
              sharedAuthProvided: hasSharedAuth,
              bootstrapTokenCandidate,
              deviceTokenCandidate,
              deviceTokenCandidateSource,
            },
            hasDeviceIdentity: Boolean(device),
            deviceId: device?.id,
            publicKey: device?.publicKey,
            role,
            scopes,
            rateLimiter: authRateLimiter,
            clientIp: browserRateLimitClientIp,
            verifyBootstrapToken: async ({ deviceId, publicKey, token, role, scopes }) => {
              const verdict = await verifyDeviceBootstrapToken({
                deviceId,
                publicKey,
                token,
                role,
                scopes,
              });
              signedInUserId = verdict.ok ? verdict.userId : undefined;
              verifiedSignInMethod = verdict.ok ? (verdict.signInMethod ?? "unknown") : undefined;
              return verdict;
            },
            verifyDeviceToken,
          }));
        }
        if (!authOk) {
          rejectUnauthorized(authResult);
          return;
        }
        // The record this key paired under, read once for the check below and the pairing checks after it, and only when
        // one of them asks; nothing between the two writes it.
        let pairedRecord: ReturnType<typeof getPairedDevice> | undefined;
        const readPairedRecord = (deviceId: string) => (pairedRecord ??= getPairedDevice(deviceId));
        // No way back to pairing: on a hosted gateway, a device that signed in through the platform comes back only
        // with an instance token, so its device token, a bootstrap from its renewal key or the shared token opens
        // nothing, and ending the device on the platform ends it here.
        if (device && platformTokenVerifier && !platformSignIn && (await readPairedRecord(device.id))?.platformSignIn) {
          markHandshakeFailure("platform-token-required", { deviceId: device.id });
          platformTokenLog().info({
            evt: PLATFORM_TOKEN_REFUSED_EVT,
            conn: connId,
            device: device.id,
            reason: "platform-token-required",
            auth: authMethod,
          });
          sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, "platform sign-in required", {
            details: { code: ConnectErrorDetailCodes.PLATFORM_TOKEN_REQUIRED, reason: "platform-token-required" },
          });
          close(1008, "platform sign-in required");
          return;
        }
        // The token is a bearer credential for five minutes; the connection keeps what it named, never the token.
        if (localRuntimeCapability || platformSignIn) {
          connectParams.auth = undefined;
        }

        const trustedProxyAuthOk = isTrustedProxyControlUiOperatorAuth({
          isControlUi,
          role,
          authMode: resolvedAuth.mode,
          authOk,
          authMethod,
        });
        const skipPairing =
          shouldSkipBackendSelfPairing({
            connectParams,
            isLocalClient,
            hasBrowserOriginHeader,
            sharedAuthOk,
            authMethod,
          }) || shouldSkipControlUiPairing(controlUiAuthPolicy, role, trustedProxyAuthOk, resolvedAuth.mode);
        if (platformSignIn && device) {
          platformWrites = await joinPlatformSignIns(device.id);
        }
        // A connect whose socket closed while auth ran pairs nothing and writes no
        // pairing metadata: no record is approved for a connect that cannot go through.
        if (isClosed()) {
          return;
        }
        const rejectRevokedDevice = (revokedDeviceId: string) => {
          setHandshakeState("failed");
          setCloseCause("pairing-required", {
            deviceId: revokedDeviceId,
            reason: "device-revoked",
          });
          send({
            type: "res",
            id: frame.id,
            ok: false,
            error: errorShape(ErrorCodes.NOT_PAIRED, "device revoked", {
              details: {
                code: ConnectErrorDetailCodes.DEVICE_REVOKED,
                reason: "device-revoked",
              },
            }),
          });
          close(1008, "device revoked");
        };
        if (device && !softwareConnect) {
          const existingPaired = await readPairedRecord(device.id);
          const revokedPlatformId = existingPaired?.platformSignIn?.deviceId
            ? platformDeviceRevocationId(existingPaired.platformSignIn.deviceId)
            : undefined;
          if (
            (await isDeviceRevoked(device.id)) ||
            (revokedPlatformId !== undefined && (await isDeviceRevoked(revokedPlatformId)))
          ) {
            rejectRevokedDevice(device.id);
            return;
          }
        }
        const isCanonicalDevice = Boolean(device && isCanonicalGatewayDeviceId(device.id));
        const normalizedClientVersion = isCanonicalDevice
          ? undefined
          : normalizeDeviceClientVersion(connectParams.client.version);
        const computeDerivedDeviceSurface = () =>
          isCanonicalDevice
            ? undefined
            : resolveDeviceSurface({
                role,
                deviceFamily: connectParams.client.deviceFamily,
                caps: connectParams.caps,
              });
        const verifiedConnectSignInMethod: DeviceSignInMethod | undefined =
          !isCanonicalDevice && (authMethod === "bootstrap-token" || authMethod === "platform-token")
            ? (verifiedSignInMethod ?? (authMethod === "platform-token" ? "platform-token" : "unknown"))
            : undefined;
        const requiresPairedDevice = Boolean(device && devicePublicKey && !skipPairing && !softwareConnect);
        if (device && devicePublicKey && !skipPairing && !softwareConnect) {
          const isInternalNetworkDevice = isCanonicalDevice;
          const formatAuditList = (items: string[] | undefined): string => {
            if (!items || items.length === 0) {
              return "<none>";
            }
            const out = new Set<string>();
            for (const item of items) {
              const trimmed = item.trim();
              if (trimmed) {
                out.add(trimmed);
              }
            }
            if (out.size === 0) {
              return "<none>";
            }
            return [...out].toSorted().join(",");
          };
          const logUpgradeAudit = (
            reason: "role-upgrade" | "scope-upgrade",
            currentRoles: string[] | undefined,
            currentScopes: string[] | undefined,
          ) => {
            logGateway.warn(
              `security audit: device access upgrade requested reason=${reason} device=${device.id} ip=${reportedClientIp ?? "unknown-ip"} auth=${authMethod} roleFrom=${formatAuditList(currentRoles)} roleTo=${role} scopesFrom=${formatAuditList(currentScopes)} scopesTo=${formatAuditList(scopes)} client=${connectParams.client.id} conn=${connId}`,
            );
          };
          // The runtime's own identity is shared by several internal callers, so
          // it reports no host metadata at all -- hardware and machine id
          // included. Several callers on several machines share that one
          // record, so a machine id on it would be a claim about whichever of
          // them connected last.
          const claimedHardware = isInternalNetworkDevice ? undefined : connectParams.client.hardware;
          const claimedMachineId = isInternalNetworkDevice ? undefined : connectParams.client.machineId;
          const buildClientPairingMetadata = () => {
            const surface = computeDerivedDeviceSurface();
            return {
              displayName: isInternalNetworkDevice
                ? PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME
                : connectParams.client.displayName,
              platform: isInternalNetworkDevice ? undefined : connectParams.client.platform,
              deviceFamily: isInternalNetworkDevice ? undefined : connectParams.client.deviceFamily,
              hardware: claimedHardware,
              machineId: claimedMachineId,
              clientId: connectParams.client.id,
              clientMode: connectParams.client.mode,
              ...(normalizedClientVersion ? { clientVersion: normalizedClientVersion } : {}),
              ...(surface ? { surface } : {}),
              role,
              scopes,
              remoteIp: reportedClientIp,
            };
          };
          const buildClientAccessMetadata = () => {
            const surface = computeDerivedDeviceSurface();
            return {
              displayName: isInternalNetworkDevice
                ? PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME
                : connectParams.client.displayName,
              ...(isInternalNetworkDevice
                ? {
                    platform: undefined,
                    deviceFamily: undefined,
                    hardware: undefined,
                    machineId: undefined,
                    clientVersion: undefined,
                    surface: undefined,
                    signInMethod: undefined,
                  }
                : {}),
              // Only when the client said so: this patch is spread onto the stored
              // record, so an absent key must leave yesterday's phrase alone
              // rather than blanking it. The machine id follows the same rule: an
              // older companion that reports none must not erase what the record
              // already knows about the computer it is.
              ...(claimedHardware ? { hardware: claimedHardware } : {}),
              ...(claimedMachineId ? { machineId: claimedMachineId } : {}),
              ...(normalizedClientVersion ? { clientVersion: normalizedClientVersion } : {}),
              ...(surface ? { surface } : {}),
              clientId: connectParams.client.id,
              clientMode: connectParams.client.mode,
              role,
              scopes,
              remoteIp: reportedClientIp,
            };
          };
          const requirePairing = async (
            reason: "not-paired" | "role-upgrade" | "scope-upgrade" | "metadata-upgrade",
            opts?: { phoneNode?: boolean },
          ) => {
            if (await isDeviceRevoked(device.id)) {
              rejectRevokedDevice(device.id);
              return false;
            }
            // [patch:g1] Auto-approve pairing for a connection that authenticated
            // via a bootstrap token. A sidecar-minted bootstrap token is itself
            // proof of authorisation: short-lived, single-use, scope-bound, and
            // issued only after the sidecar validated the user's password. So the
            // device may pair without a separate human approval -- including
            // REMOTE browsers, which silent local pairing alone does not cover.
            // Scoped strictly to method "bootstrap-token" + the initial
            // "not-paired" so it can never widen pairing for shared-token or
            // device-token-less connections. See private-repo/1p/plans/auth-and-connections/sections/01-per-device-gateway-tokens.md.
            const allowBootstrapAutoPair = authMethod === "bootstrap-token" && reason === "not-paired";
            // An instance token is the platform's word for the person and the device, and the scopes it may ask for
            // were held to its role's bootstrap profile before it got here: no approval for any reason (contract v1).
            const allowPlatformTokenAutoPair = authMethod === "platform-token";
            const allowSilentLocalPairing =
              allowBootstrapAutoPair ||
              allowPlatformTokenAutoPair ||
              shouldAllowSilentLocalPairing({
                isLocalClient,
                hasBrowserOriginHeader,
                isControlUi,
                isWebchat,
                reason,
              });
            const pairing = await requestDevicePairing({
              deviceId: device.id,
              publicKey: devicePublicKey,
              ...buildClientPairingMetadata(),
              silent: allowSilentLocalPairing,
            });
            const context = buildRequestContext();
            // [patch:g1] Force auto-approval for bootstrap-token auth even when the
            // merged pending-request `silent` flag is false. requestDevicePairing
            // (device-pairing.ts) keeps a request interactive if ANY prior pending
            // request for the device was interactive, so stale non-silent requests
            // from earlier failed attempts would otherwise downgrade a legitimate
            // bootstrap auto-pair to "pairing required". The bootstrap token is
            // proof of authorisation, so approve regardless of the merged flag.
            //
            // A Sidekick phone that is already paired as a chat client, and
            // could approve this request itself (it holds operator.pairing),
            // adds the node role without a second approval: one device, two
            // roles (Sidekick Mobile phase 8). Only the node role, only for a
            // phone app's client id, only with the device's own node token.
            const autoApprove =
              pairing.request.silent === true ||
              allowBootstrapAutoPair ||
              allowPlatformTokenAutoPair ||
              opts?.phoneNode === true;
            if (autoApprove) {
              // A device connected right now with the same machine id is a
              // clone of one image, not a reinstall, so its row is kept. One
              // that is not connected may be a clone that is rebooting, and no
              // one is looking at the Devices page, so what is retired is
              // forgotten rather than denylisted and can pair again.
              const approved = await approveDevicePairing(pairing.request.requestId, {
                connectedDeviceIds: context.listConnectedDeviceIds(),
                forgetReplaced: true,
                onWrite: platformWrites?.onWrite,
                ...(verifiedConnectSignInMethod
                  ? { signInMethod: verifiedConnectSignInMethod, replaceSignInMethod: true }
                  : {}),
              });
              if (approved?.status === "approved") {
                logGateway.info(
                  `device pairing auto-approved device=${approved.device.deviceId} role=${approved.device.role ?? "unknown"}`,
                );
                // The clean-up the operator's approval does (`device.pair.approve`):
                // a retired row keeps no renewal key to hand itself a fresh
                // connection, and no socket.
                for (const replacedDeviceId of approved.replaced) {
                  recordDeviceAccessEnded(replacedDeviceId);
                  context.closeDeviceConnections(replacedDeviceId, 1008, "device replaced");
                  const companionKeysRemoved = await revokeCompanionKeysForRemovedDevice(replacedDeviceId);
                  await revokeAuthSessionForRemovedDevice(replacedDeviceId);
                  logGateway.info(
                    `device pairing replaced device=${replacedDeviceId} by=${approved.device.deviceId} ` +
                      `revoked=no companionKeys=${companionKeysRemoved}`,
                  );
                }
                context.broadcast(
                  "device.pair.resolved",
                  {
                    requestId: pairing.request.requestId,
                    deviceId: approved.device.deviceId,
                    decision: "approved",
                    ts: Date.now(),
                  },
                  { dropIfSlow: true },
                );
              }
            } else if (pairing.created) {
              context.broadcast("device.pair.requested", pairing.request, { dropIfSlow: true });
            }
            if (!autoApprove) {
              setHandshakeState("failed");
              setCloseCause("pairing-required", {
                deviceId: device.id,
                requestId: pairing.request.requestId,
                reason,
              });
              send({
                type: "res",
                id: frame.id,
                ok: false,
                error: errorShape(ErrorCodes.NOT_PAIRED, "pairing required", {
                  details: {
                    code: ConnectErrorDetailCodes.PAIRING_REQUIRED,
                    requestId: pairing.request.requestId,
                    reason,
                  },
                }),
              });
              close(1008, "pairing required");
              return false;
            }
            return true;
          };

          const paired = await readPairedRecord(device.id);
          const isPaired = paired?.publicKey === devicePublicKey;
          if (!isPaired) {
            const ok = await requirePairing("not-paired");
            if (!ok) {
              return;
            }
          } else {
            const claimedPlatform = connectParams.client.platform;
            const pairedPlatform = isInternalNetworkDevice ? undefined : paired.platform;
            const claimedDeviceFamily = connectParams.client.deviceFamily;
            const pairedDeviceFamily = isInternalNetworkDevice ? undefined : paired.deviceFamily;
            const metadataPinning = resolvePinnedClientMetadata({
              claimedPlatform,
              claimedDeviceFamily,
              pairedPlatform,
              pairedDeviceFamily,
            });
            const { platformMismatch, deviceFamilyMismatch } = metadataPinning;
            if (platformMismatch || deviceFamilyMismatch) {
              logGateway.warn(
                `security audit: device metadata upgrade requested reason=metadata-upgrade device=${device.id} ip=${reportedClientIp ?? "unknown-ip"} auth=${authMethod} payload=${deviceAuthPayloadVersion ?? "unknown"} claimedPlatform=${claimedPlatform ?? "<none>"} pinnedPlatform=${pairedPlatform ?? "<none>"} claimedDeviceFamily=${claimedDeviceFamily ?? "<none>"} pinnedDeviceFamily=${pairedDeviceFamily ?? "<none>"} client=${connectParams.client.id} conn=${connId}`,
              );
              const ok = await requirePairing("metadata-upgrade");
              if (!ok) {
                return;
              }
            } else {
              if (metadataPinning.pinnedPlatform) {
                connectParams.client.platform = metadataPinning.pinnedPlatform;
              }
              if (metadataPinning.pinnedDeviceFamily) {
                connectParams.client.deviceFamily = metadataPinning.pinnedDeviceFamily;
              }
            }
            const pairedRoles = Array.isArray(paired.roles) ? paired.roles : paired.role ? [paired.role] : [];
            const pairedScopes = Array.isArray(paired.scopes)
              ? paired.scopes
              : Array.isArray(paired.approvedScopes)
                ? paired.approvedScopes
                : [];
            const allowedRoles = new Set(pairedRoles);
            if (allowedRoles.size === 0) {
              logUpgradeAudit("role-upgrade", pairedRoles, pairedScopes);
              const ok = await requirePairing("role-upgrade");
              if (!ok) {
                return;
              }
            } else if (!allowedRoles.has(role)) {
              logUpgradeAudit("role-upgrade", pairedRoles, pairedScopes);
              const phoneNode = isPhoneNodeRoleUpgrade({
                role,
                clientId: connectParams.client.id,
                authMethod,
                pairedRoles,
                pairedScopes,
              });
              const ok = await requirePairing("role-upgrade", { phoneNode });
              if (!ok) {
                return;
              }
            }

            if (scopes.length > 0) {
              if (pairedScopes.length === 0) {
                logUpgradeAudit("scope-upgrade", pairedRoles, pairedScopes);
                const ok = await requirePairing("scope-upgrade");
                if (!ok) {
                  return;
                }
              } else {
                const scopesAllowed = roleScopesAllow({
                  role,
                  requestedScopes: scopes,
                  allowedScopes: pairedScopes,
                });
                if (!scopesAllowed) {
                  logUpgradeAudit("scope-upgrade", pairedRoles, pairedScopes);
                  const ok = await requirePairing("scope-upgrade");
                  if (!ok) {
                    return;
                  }
                }
              }
            }

            // Metadata pinning is approval-bound. Reconnects can update access metadata,
            // but platform/device family must stay on the approved pairing record.
            await updatePairedDeviceMetadata(device.id, buildClientAccessMetadata());
          }
        }

        // The credential's scopes, set after every step that clears or narrows a frame's own; no device token is minted.
        if (appSession) {
          scopes = [...appSession.scopes];
          connectParams.scopes = scopes;
        } else if (softwareConnect) {
          // Software callers are bounded to read and write tiers at most (never admin, approvals, or pairing),
          // and every method frame is also re-checked against the registered checker at that method's tier.
          scopes = [READ_SCOPE, WRITE_SCOPE];
          connectParams.scopes = scopes;
        }
        // A platform connect binds the record its key paired under to the platform device here, once every check has
        // passed and before anything else is written for it: its device token, its last-connected stamp, its presence,
        // its registration and hello-ok all come after, so no connection serves a request or hears an event on an
        // instance token without its binding. A connect that is refused, or whose socket closes, before the binding is
        // written leaves a record paired before as it was, its device token and renewal key still good, and takes away
        // a record it paired itself, unrevoked. The record that holds a platform device keeps it: when another key bound
        // it in the moment since the handshake checked (two connects at once), this one is refused like a token refused
        // at the start, with no token of any record touched.
        let platformBound: { previous: PlatformSignInBinding | null } | undefined;
        let connectedDeviceStamped = false;
        let presenceConnected = false;
        let presenceKey: string | undefined;
        // Takes back the connected stamp and the presence of a connect that is not registered.
        const abortClosedHandshake = async () => {
          clearHandshakeTimer();
          if (connectedDeviceStamped && device) {
            connectedDeviceStamped = false;
            const stillConnected = buildRequestContext().listConnectedDeviceIds().has(device.id);
            if (!stillConnected) {
              try {
                await markDevicePairingDisconnected(device.id);
              } catch (err) {
                logWsControl.warn(`failed to record last disconnect for ${device.id}: ${formatError(err)}`);
              }
            }
          }
          if (presenceConnected && presenceKey) {
            presenceConnected = false;
            const stillPresent =
              hasLivePresenceKey?.(presenceKey) ??
              Boolean(
                device && presenceKey === device.id && buildRequestContext().listConnectedDeviceIds().has(device.id),
              );
            if (!stillPresent) {
              upsertPresence(presenceKey, { reason: "disconnect" });
              incrementPresenceVersion();
            }
          }
        };
        if (platformSignIn && device && platformWrites) {
          if (isClosed()) {
            return;
          }
          let binding: PlatformDeviceBindingResult;
          try {
            binding = await platformWrites.bind({
              deviceId: platformSignIn.deviceId,
              subject: platformSignIn.subject,
            });
          } catch (err) {
            logGateway.warn(`binding ${device.id} to its platform device failed: ${formatForLog(err)}`);
            await takeBackPlatformWrites();
            refusePlatformToken("unavailable");
            return;
          }
          if (!binding.ok) {
            if (binding.reason === "bound-elsewhere") {
              platformTokenLog().info({
                evt: PLATFORM_TOKEN_REFUSED_EVT,
                conn: connId,
                device: device.id,
                reason: "device-bound-elsewhere",
                heldBy: binding.heldBy,
              });
            } else {
              logGateway.warn(`binding ${device.id} to its platform device failed: its record is gone`);
            }
            await takeBackPlatformWrites();
            refusePlatformToken(binding.reason === "bound-elsewhere" ? "device-bound-elsewhere" : "unavailable");
            return;
          }
          platformBound = { previous: binding.previous };
          if (isClosed()) {
            return;
          }
        }
        if (isClosed()) {
          return;
        }
        // A device on an instance token is handed one too, for the HTTP routes it uses (uploads, signed file links): it
        // opens no connection on a hosted gateway, and it dies with the device's last connection in its role (contract
        // v1.1, `ws-connection.ts` and `platform-device-binding.ts`).
        const deviceToken = device
          ? await ensureDeviceToken({ deviceId: device.id, role, scopes, onWrite: platformWrites?.onWrite })
          : null;
        if (isClosed()) {
          await abortClosedHandshake();
          return;
        }
        // The handshake has been decided by here, so this stamps only devices
        // that actually got in. It answers the question a Devices row cannot
        // otherwise answer about an OFFLINE computer -- when was it last here --
        // and hands back the record, whose label is the name every surface shows
        // for this computer. Silent for an unpaired connection: there is no
        // record to stamp. The connected set lets a numbered device take its
        // machine's own name back from a row that is not here.
        const finalDeviceSurface = computeDerivedDeviceSurface();
        const connectedDeviceRecord = device
          ? await markDevicePairingConnected(device.id, undefined, undefined, {
              connectedDeviceIds: buildRequestContext().listConnectedDeviceIds(),
              signedInUserId,
              sessionUserId: deviceSessionUserId(device.id),
              ...(verifiedConnectSignInMethod ? { signInMethod: verifiedConnectSignInMethod } : {}),
              ...(normalizedClientVersion ? { clientVersion: normalizedClientVersion } : {}),
              ...(finalDeviceSurface ? { surface: finalDeviceSurface } : {}),
            })
          : null;
        connectedDeviceStamped = Boolean(connectedDeviceRecord);
        if (isClosed()) {
          await abortClosedHandshake();
          return;
        }
        const rejectIfPairingRevokedOrMissing = async (knownPaired?: null): Promise<boolean> => {
          if (!device || softwareConnect) {
            return false;
          }
          const latestPaired =
            knownPaired === null ? null : requiresPairedDevice ? await getPairedDevice(device.id) : undefined;
          const latestPlatformId =
            platformSignIn?.deviceId ??
            latestPaired?.platformSignIn?.deviceId ??
            connectedDeviceRecord?.platformSignIn?.deviceId;
          const latestRevokedPlatformId = latestPlatformId ? platformDeviceRevocationId(latestPlatformId) : undefined;
          if (
            (await isDeviceRevoked(device.id)) ||
            (latestRevokedPlatformId !== undefined && (await isDeviceRevoked(latestRevokedPlatformId)))
          ) {
            rejectRevokedDevice(device.id);
            return true;
          }
          if (requiresPairedDevice && !latestPaired) {
            setHandshakeState("failed");
            setCloseCause("pairing-required", { deviceId: device.id, reason: "device-unpaired" });
            sendHandshakeErrorResponse(ErrorCodes.NOT_PAIRED, "device unpaired");
            close(1008, "device unpaired");
            return true;
          }
          return false;
        };
        if (requiresPairedDevice && !connectedDeviceRecord && (await rejectIfPairingRevokedOrMissing(null))) {
          await abortClosedHandshake();
          return;
        }

        if (role === "node") {
          const cfg = loadConfig();
          const allowlist = resolveNodeCommandAllowlist(cfg, {
            platform: connectParams.client.platform,
            deviceFamily: connectParams.client.deviceFamily,
          });
          const declared = Array.isArray(connectParams.commands) ? connectParams.commands : [];
          const filtered = declared.map((cmd) => cmd.trim()).filter((cmd) => cmd.length > 0 && allowlist.has(cmd));
          connectParams.commands = filtered;
        }

        const shouldTrackPresence = !localRuntimeCapability && !isGatewayCliClient(connectParams.client);
        const clientId = connectParams.client.id;
        const instanceId = connectParams.client.instanceId;
        presenceKey = shouldTrackPresence ? (device?.id ?? instanceId ?? connId) : undefined;

        logWs("in", "connect", {
          connId,
          client: connectParams.client.id,
          clientDisplayName: connectParams.client.displayName,
          version: connectParams.client.version,
          mode: connectParams.client.mode,
          clientId,
          platform: connectParams.client.platform,
          auth: authMethod,
        });

        if (presenceKey) {
          upsertPresence(presenceKey, {
            host: connectParams.client.displayName ?? connectParams.client.id ?? os.hostname(),
            ip: isLocalClient ? undefined : reportedClientIp,
            version: connectParams.client.version,
            platform: connectParams.client.platform,
            deviceFamily: connectParams.client.deviceFamily,
            modelIdentifier: connectParams.client.modelIdentifier,
            mode: connectParams.client.mode,
            deviceId: device?.id,
            roles: [role],
            scopes,
            instanceId: device?.id ?? instanceId,
            reason: "connect",
          });
          incrementPresenceVersion();
          presenceConnected = true;
        }

        const snapshot = localRuntimeCapability ? buildLocalRuntimeSnapshot() : buildGatewaySnapshot();
        // Embed the slim health snapshot in hello: the UI reads only the agent
        // roster, and the full snapshot (channels/probes/session detail) stays
        // behind the `health` RPC for the CLI.
        const cachedHealth = getSlimHealthCache();
        if (cachedHealth && !localRuntimeCapability) {
          snapshot.health = cachedHealth;
          snapshot.stateVersion.health = getHealthVersion();
        }
        const helloOnboarding = await resolveHelloOnboardingSnapshot({
          role,
          scopes,
          deviceId: device?.id,
          isAppSession: Boolean(appSession),
          isLocalRuntimeCapability: Boolean(localRuntimeCapability),
          isPlatformToken: Boolean(platformSignIn),
          isPlatformCaller: Boolean(softwareConnect),
          isLocalHostOperator:
            isRuntimeSelfConnection &&
            !hasBrowserOriginHeader &&
            isGatewayCliClient(connectParams.client) &&
            role === "operator" &&
            scopes.includes(ADMIN_SCOPE) &&
            !appSession &&
            !platformSignIn &&
            !softwareConnect &&
            !localRuntimeCapability,
        });
        if (helloOnboarding) {
          snapshot.onboarding = helloOnboarding;
        }
        const canvasCapability = role === "node" && canvasHostUrl ? mintCanvasCapabilityToken() : undefined;
        const canvasCapabilityExpiresAtMs = canvasCapability ? Date.now() + CANVAS_CAPABILITY_TTL_MS : undefined;
        const scopedCanvasHostUrl =
          canvasHostUrl && canvasCapability
            ? (buildCanvasScopedHostUrl(canvasHostUrl, canvasCapability) ?? canvasHostUrl)
            : canvasHostUrl;
        // Resolved once per process behind the cache, so this is a field read
        // on the handshake path, not a disk read per connection.
        const helloBuildInfo = getPlayerOneBuildInfo();
        const helloMethods = localRuntimeCapability ? [...localRuntimeCapability.allowedMethods] : gatewayMethods;
        const helloOk = {
          type: "hello-ok",
          protocol: PROTOCOL_VERSION,
          server: {
            // `version` keeps its established meaning (the runtime service
            // version, which deployments override with PLAYER_ONE_VERSION); the
            // commit and build time come from the runtime's own build stamp.
            version: resolveRuntimeServiceVersion(process.env),
            connId,
            commit: helloBuildInfo.commit,
            builtAt: helloBuildInfo.builtAt,
          },
          features: {
            methods: helloMethods,
            events: localRuntimeCapability ? [] : events,
            capabilities: [
              ...(helloMethods.includes("workspace.files.upload") ? ["workspace.files.upload.baseHash"] : []),
              ...(helloMethods.includes("project.avatar.set") ? ["avatar.initials"] : []),
              ...(helloMethods.includes("sidebar.chats.set_picture") ? ["chat.avatar.initials"] : []),
            ],
          },
          snapshot,
          canvasHostUrl: scopedCanvasHostUrl,
          auth: deviceToken
            ? {
                deviceToken: deviceToken.token,
                role: deviceToken.role,
                scopes: deviceToken.scopes,
                issuedAtMs: deviceToken.rotatedAtMs ?? deviceToken.createdAtMs,
              }
            : undefined,
          policy: {
            maxPayload: MAX_PAYLOAD_BYTES,
            maxBufferedBytes: MAX_BUFFERED_BYTES,
            tickIntervalMs: TICK_INTERVAL_MS,
          },
        };

        const rejectIfEndedSync = (): boolean => {
          if (isClosed()) {
            return true;
          }
          if (appSession && !getAppCredentialStore().isLive(appSession.credential)) {
            markHandshakeFailure("app-credential-refused", { reason: "unknown-credential" });
            sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, "app credential refused", {
              details: { code: ConnectErrorDetailCodes.APP_CREDENTIAL_INVALID, reason: "unknown-credential" },
            });
            close(1008, "app credential refused");
            return true;
          }
          if (
            device &&
            deviceAccessEndedSince(accessMark, {
              deviceId: device.id,
              platformDeviceId: platformSignIn ? platformDeviceRevocationId(platformSignIn.deviceId) : undefined,
              userId: platformSignIn ? undefined : (signedInUserId ?? connectedDeviceRecord?.signedInUserId),
            })
          ) {
            markHandshakeFailure("unauthorized", { reason: "sign-in-ended" });
            sendHandshakeErrorResponse(ErrorCodes.INVALID_REQUEST, SIGN_IN_ENDED_CLOSE_REASON);
            close(1008, SIGN_IN_ENDED_CLOSE_REASON);
            return true;
          }
          return false;
        };
        if (isClosed() || (await rejectIfPairingRevokedOrMissing()) || rejectIfEndedSync()) {
          await abortClosedHandshake();
          return;
        }
        clearHandshakeTimer();
        // The first time a record is bound, the renewal key a device-code sign-in left goes: it could only mint a
        // bootstrap this device may no longer use. Last, once the connect is going through, so a connect undone above
        // leaves it; and the connect goes on if this fails, since a renewal key a bound record keeps opens nothing on a
        // hosted gateway (the no-way-back check above).
        if (platformBound && !platformBound.previous && device) {
          try {
            await revokeCompanionKeysForRemovedDevice(device.id);
          } catch (err) {
            logGateway.warn(`revoking ${device.id}'s renewal key failed: ${formatForLog(err)}`);
          }
          if (isClosed() || (await rejectIfPairingRevokedOrMissing()) || rejectIfEndedSync()) {
            await abortClosedHandshake();
            return;
          }
        }
        // These mutations belong to the runtime's own lifecycle, not to every
        // client that happens to arrive over loopback. Bind them to the verified
        // canonical Ed25519 device identity. `isLocalClient` is deliberately not
        // used here: when loopback is configured as a trusted proxy, a genuine
        // direct self-connection without forwarding headers is classified as
        // unknown (fail-closed) and must not lose its cryptographic authority.
        const allowGatewayRuntimeSessionMutation =
          !softwareConnect &&
          Boolean(device && isCanonicalGatewayDeviceId(device.id)) &&
          !hasBrowserOriginHeader &&
          connectParams.client.id === GATEWAY_CLIENT_IDS.GATEWAY_CLIENT &&
          connectParams.client.mode === GATEWAY_CLIENT_MODES.BACKEND;
        // The clock this connection's instance token runs on: `auth.renew` moves it, and when it runs out the
        // connection is closed with 4401 for the phone to exchange again and reconnect.
        const platformToken: PlatformTokenConnection | undefined = platformSignIn // secret-scan-ok: a clock, no credential
          ? openPlatformTokenConnection({
              claims: platformSignIn,
              onExpired: () => {
                // A socket that closed before its close listener below was attached leaves the clock running.
                if (isClosed()) {
                  return;
                }
                platformTokenLog().info({ evt: PLATFORM_TOKEN_EXPIRED_EVT, conn: connId, device: device?.id });
                setCloseCause(PLATFORM_TOKEN_EXPIRED_CLOSE_REASON);
                close(PLATFORM_TOKEN_EXPIRED_CLOSE_CODE, PLATFORM_TOKEN_EXPIRED_CLOSE_REASON);
              },
            })
          : undefined;
        if (platformToken) {
          socket.once("close", () => platformToken.end());
          platformTokenLog().info({ evt: PLATFORM_TOKEN_CONNECTED_EVT, conn: connId, device: device?.id, role });
        }
        const platformCaller: PlatformCallerConnection | undefined = softwareConnect
          ? openPlatformCallerConnection({
              actor: softwareConnect.actor,
              expiresAtMs: softwareConnect.expiresAtMs,
              token: softwareConnect.token,
              checker: softwareConnect.checker,
              onExpired: () => {
                if (isClosed()) {
                  return;
                }
                platformTokenLog().info({
                  evt: PLATFORM_TOKEN_EXPIRED_EVT,
                  conn: connId,
                  actor: softwareConnect.actor,
                });
                setCloseCause(PLATFORM_TOKEN_EXPIRED_CLOSE_REASON);
                close(PLATFORM_TOKEN_EXPIRED_CLOSE_CODE, PLATFORM_TOKEN_EXPIRED_CLOSE_REASON);
              },
            })
          : undefined;
        if (platformCaller) {
          socket.once("close", () => platformCaller.end());
          platformTokenLog().info({
            evt: PLATFORM_TOKEN_CONNECTED_EVT,
            conn: connId,
            actor: platformCaller.actor,
            role,
          });
        }
        const localHostOperator =
          isRuntimeSelfConnection &&
          !hasBrowserOriginHeader &&
          isGatewayCliClient(connectParams.client) &&
          role === "operator" &&
          scopes.includes(ADMIN_SCOPE) &&
          !appSession &&
          !platformToken &&
          !platformCaller &&
          !localRuntimeCapability;
        const nextClient: GatewayWsClient = {
          socket,
          connect: connectParams,
          connId,
          presenceKey,
          clientIp: reportedClientIp,
          canvasHostUrl,
          canvasCapability,
          canvasCapabilityExpiresAtMs,
          internal:
            localRuntimeCapability ||
            allowGatewayRuntimeSessionMutation ||
            localHostOperator ||
            appSession ||
            platformToken ||
            platformCaller
              ? {
                  ...(localRuntimeCapability ? { localRuntimeCapability } : {}),
                  ...(localHostOperator ? { localHostOperator: true } : {}),
                  ...(appSession ? { app: appConnectionMark(appSession) } : {}),
                  ...(platformToken ? { platformToken } : {}),
                  ...(platformCaller ? { platformCaller } : {}),
                  ...(allowGatewayRuntimeSessionMutation
                    ? {
                        allowEphemeralSessionDelete: true,
                        allowAcpSessionCreate: true,
                        allowCronCreatedBy: true,
                        allowMessageOrigin: true,
                      }
                    : {}),
                }
              : undefined,
        };
        if (isClosed()) {
          platformToken?.end();
          platformCaller?.end();
          await abortClosedHandshake();
          return;
        }
        setSocketMaxPayload(socket, MAX_PAYLOAD_BYTES);
        if (!setClient(nextClient)) {
          platformToken?.end();
          platformCaller?.end();
          await abortClosedHandshake();
          return;
        }
        platformWrites?.registered();
        setHandshakeState("connected");

        logWs("out", "hello-ok", {
          connId,
          methods: gatewayMethods.length,
          events: events.length,
          presence: snapshot.presence.length,
          stateVersion: snapshot.stateVersion.presence,
        });

        if (isStarRequestOwner(nextClient)) {
          snapshot.starRequestEligible = true;
        }
        send({ type: "res", id: frame.id, ok: true, payload: helloOk });

        // Registered after hello-ok is on the socket: registering starts calls to the computer at once (its quota read),
        // and a computer answers calls only once it has hello-ok.
        if (role === "node") {
          const context = buildRequestContext();
          const nodeSession = context.nodeRegistry.register(nextClient, {
            remoteIp: reportedClientIp,
            label: connectedDeviceRecord?.label,
          });
          // A chat that was driving this computer a minute ago is told it is
          // back, and in what mode, rather than waiting for its next prompt
          // build to notice. Writes nothing when no session used it recently,
          // and nothing at all for a node that declares no Sidekick mode.
          const sidekickMode = readSidekickModeFromCaps(nodeSession.caps);
          if (sidekickMode) {
            announceSidekickConnectionChange({
              nodeId: nodeSession.nodeId,
              connected: true,
              mode: sidekickMode,
              computer: sidekickComputerName(nodeSession),
            });
            notifyMachineQuotaNodeConnected(nodeSession.nodeId);
          }
          const instanceIdRaw = connectParams.client.instanceId;
          const instanceId = typeof instanceIdRaw === "string" ? instanceIdRaw.trim() : "";
          const nodeIdsForPairing = new Set<string>([nodeSession.nodeId]);
          if (instanceId) {
            nodeIdsForPairing.add(instanceId);
          }
          for (const nodeId of nodeIdsForPairing) {
            void updatePairedNodeMetadata(nodeId, {
              lastConnectedAtMs: nodeSession.connectedAtMs,
            }).catch((err) => logGateway.warn(`failed to record last connect for ${nodeId}: ${formatForLog(err)}`));
          }
          recordRemoteNodeInfo({
            nodeId: nodeSession.nodeId,
            displayName: nodeSession.displayName,
            platform: nodeSession.platform,
            deviceFamily: nodeSession.deviceFamily,
            commands: nodeSession.commands,
            remoteIp: nodeSession.remoteIp,
          });
          void refreshRemoteNodeBins({
            nodeId: nodeSession.nodeId,
            platform: nodeSession.platform,
            deviceFamily: nodeSession.deviceFamily,
            commands: nodeSession.commands,
            cfg: loadConfig(),
          }).catch((err) => logGateway.warn(`remote bin probe failed for ${nodeSession.nodeId}: ${formatForLog(err)}`));
          void loadVoiceWakeConfig()
            .then((cfg) => {
              context.nodeRegistry.sendEvent(nodeSession.nodeId, "voicewake.changed", {
                triggers: cfg.triggers,
              });
            })
            .catch((err) =>
              logGateway.warn(`voicewake snapshot failed for ${nodeSession.nodeId}: ${formatForLog(err)}`),
            );
        }

        if (helloOnboarding) {
          scheduleHelloAccountProfileBackfill(logGateway);
        }
        void refreshGatewayHealthSnapshot({ probe: true }).catch((err) =>
          logHealth.error(`post-connect health refresh failed: ${formatError(err)}`),
        );
        return;
      }

      // After handshake, accept only req frames
      if (!validateRequestFrame(parsed)) {
        send({
          type: "res",
          id: (parsed as { id?: unknown })?.id ?? "invalid",
          ok: false,
          error: errorShape(
            ErrorCodes.INVALID_REQUEST,
            `invalid request frame: ${formatValidationErrors(validateRequestFrame.errors)}`,
          ),
        });
        return;
      }
      const req = parsed;
      logWs("in", "req", { connId, id: req.id, method: req.method });
      const metricMethod = knownMethodName(req.method, gatewayMethods, extraHandlers);
      const respond = (ok: boolean, payload?: unknown, error?: ErrorShape, meta?: Record<string, unknown>) => {
        // A measurement only: it must never stop the response below.
        try {
          const handlerMs = performance.now() - receivedAt;
          recordWsHandler(metricMethod, handlerMs, ok);
          if (shouldLogSlowWsCall(handlerMs)) {
            logGateway.info(
              `[queues] lvl=info evt=ws-slow-call method=${metricMethod} handlerMs=${Math.round(handlerMs)} ok=${ok} conn=${connId.slice(0, 8)} id=${logSafeRequestId(req.id)}`,
            );
          }
        } catch {
          /* a measurement only */
        }
        send({ type: "res", id: req.id, ok, payload, error }, metricMethod);
        const unauthorizedRoleError = isUnauthorizedRoleError(error);
        let logMeta = meta;
        if (unauthorizedRoleError) {
          const unauthorizedDecision = unauthorizedFloodGuard.registerUnauthorized();
          if (unauthorizedDecision.suppressedSinceLastLog > 0) {
            logMeta = {
              ...logMeta,
              suppressedUnauthorizedResponses: unauthorizedDecision.suppressedSinceLastLog,
            };
          }
          if (!unauthorizedDecision.shouldLog) {
            return;
          }
          if (unauthorizedDecision.shouldClose) {
            setCloseCause("repeated-unauthorized-requests", {
              unauthorizedCount: unauthorizedDecision.count,
              method: req.method,
            });
            queueMicrotask(() => close(1008, "repeated unauthorized calls"));
          }
          logMeta = {
            ...logMeta,
            unauthorizedCount: unauthorizedDecision.count,
          };
        } else {
          unauthorizedFloodGuard.reset();
        }
        logWs("out", "res", {
          connId,
          id: req.id,
          ok,
          method: req.method,
          errorCode: wsResponseErrorCode(ok, error, payload),
          errorMessage: error?.message,
          ...logMeta,
        });
      };

      void (async () => {
        await handleGatewayRequest({
          req,
          respond,
          client,
          isWebchatConnect,
          extraHandlers,
          context: buildRequestContext(),
        });
      })().catch((err) => {
        logGateway.error(`request handler failed: ${formatForLog(err)}`);
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
      });
    } catch (err) {
      logGateway.error(`parse/handle error: ${String(err)}`);
      logWs("out", "parse-error", { connId, error: formatForLog(err) });
      if (!getClient()) {
        close();
      }
    } finally {
      await takeBackPlatformWrites();
    }
  });
}

function getRawDataByteLength(data: unknown): number {
  if (Buffer.isBuffer(data)) {
    return data.byteLength;
  }
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.byteLength, 0);
  }
  if (data instanceof ArrayBuffer) {
    return data.byteLength;
  }
  return Buffer.byteLength(String(data));
}

function setSocketMaxPayload(socket: WebSocket, maxPayload: number): void {
  const receiver = (
    socket as {
      _receiver?: {
        _maxPayload?: number;
        _extensions?: Record<string, { _maxPayload?: number }>;
      };
    }
  )._receiver;
  if (!receiver) {
    return;
  }
  receiver._maxPayload = maxPayload;
  // permessage-deflate enforces its own decompressed-size limit, captured at
  // construction from the pre-auth maxPayload. Raising only receiver._maxPayload
  // leaves compressed connections (every browser negotiates permessage-deflate)
  // capped at MAX_PREAUTH_PAYLOAD_BYTES, so any post-auth client frame larger
  // than that is rejected with WS 1009 even though hello-ok advertised the full
  // limit. Raise the extension's limit too. Key is PerMessageDeflate.extensionName
  // ("permessage-deflate") in ws.
  const pmd = receiver._extensions?.["permessage-deflate"];
  if (pmd) {
    pmd._maxPayload = maxPayload;
  }
}
