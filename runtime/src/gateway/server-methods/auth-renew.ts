/**
 * `auth.renew { platformToken }`: a connection that signed in with an instance token (`gateway/platform-token.ts`)
 * hands over the next one before its own expires, and lives on until the new one's `exp` (contract v1, section 3).
 *
 * THE SUBJECT IS ALWAYS THE CALLING CONNECTION. The new token must name the same person (`sub`) and the same platform
 * device (`device_id`) the connection signed in with, so a renewal can extend a connection and never turn it into
 * somebody else's. The person is signed in again on the way, as every web sign-in does, because the role can change.
 * A refused renewal changes nothing: the connection keeps its old token's clock and is closed when that runs out.
 * Both roles may call it, a phone's chat connection and its node alike (`DUAL_ROLE_METHODS`).
 */

import { getPairedDevice, isDeviceRevoked, platformDeviceRevocationId } from "../../infra/device-pairing.js";
import { signInPlatformTokenUser } from "../connection-user.js";
import type { PlatformTokenConnection } from "../platform-token-connection.js";
import { peekProcessPlatformTokenVerifier } from "../platform-token-process.js";
import {
  PLATFORM_TOKEN_RENEW_REFUSED_EVT,
  platformTokenLog,
  type PlatformTokenClaims,
  type PlatformTokenVerifier,
} from "../platform-token.js";
import { ErrorCodes, errorShape, validateAuthRenewParams } from "../protocol/index.js";
import { respondInvalidParams } from "./nodes.helpers.js";
import type { GatewayClient, GatewayRequestContext, GatewayRequestHandlers, RespondFn } from "./types.js";

export const AUTH_RENEW_METHOD = "auth.renew";

export type AuthRenewHandlerDeps = {
  verifier: () => PlatformTokenVerifier | undefined;
  /** Puts the person in the roster again; false when the instance refuses them. */
  signIn: (claims: PlatformTokenClaims) => boolean;
  /** Checks whether a device id (Arc key id or `platform:<device_id>`) is locally revoked. */
  isDeviceRevoked?: (deviceId: string) => Promise<boolean>;
  /** Checks whether the device's pairing record still exists in the local store. */
  hasPairedDevice?: (deviceId: string) => Promise<boolean>;
};

const defaultDeps: Required<AuthRenewHandlerDeps> = {
  verifier: peekProcessPlatformTokenVerifier,
  signIn: (claims) => signInPlatformTokenUser(claims) !== null,
  isDeviceRevoked: (deviceId) => isDeviceRevoked(deviceId),
  hasPairedDevice: async (deviceId) => (await getPairedDevice(deviceId)) !== null,
};

export function createAuthRenewHandlers(deps: AuthRenewHandlerDeps = defaultDeps): GatewayRequestHandlers {
  return {
    [AUTH_RENEW_METHOD]: async ({ params, respond, client, context }) => {
      if (!validateAuthRenewParams(params)) {
        respondInvalidParams({ respond, method: AUTH_RENEW_METHOD, validator: validateAuthRenewParams });
        return;
      }
      const connection = client?.internal?.platformToken;
      if (!connection) {
        refuse(respond, "not-platform-connection", "this connection did not sign in with a platform token");
        return;
      }
      const verifier = deps.verifier();
      if (!verifier) {
        refuse(respond, "not-hosted", "this gateway does not take platform tokens");
        return;
      }
      const verdict = await verifier.verifyPlatformToken(params.platformToken);
      if (!verdict.ok) {
        platformTokenLog().info({
          evt: PLATFORM_TOKEN_RENEW_REFUSED_EVT,
          conn: client?.connId,
          reason: verdict.reason,
          detail: verdict.detail,
        });
        refuse(respond, verdict.reason, "platform token refused", verdict.reason === "unavailable");
        return;
      }
      const { claims } = verdict;
      if (claims.subject !== connection.subject || claims.deviceId !== connection.deviceId) {
        platformTokenLog().info({
          evt: PLATFORM_TOKEN_RENEW_REFUSED_EVT,
          conn: client?.connId,
          reason: "other-device",
        });
        refuse(respond, "other-device", "the platform token names another person or device");
        return;
      }
      const checkRevoked = deps.isDeviceRevoked ?? defaultDeps.isDeviceRevoked;
      const checkPaired = deps.hasPairedDevice ?? defaultDeps.hasPairedDevice;
      const arcDeviceId = client?.connect?.device?.id?.trim();
      const revoked =
        (arcDeviceId ? await checkRevoked(arcDeviceId) : false) ||
        (await checkRevoked(platformDeviceRevocationId(claims.deviceId)));
      if (revoked) {
        platformTokenLog().info({
          evt: PLATFORM_TOKEN_RENEW_REFUSED_EVT,
          conn: client?.connId,
          reason: "device-revoked",
        });
        refuse(respond, "device-revoked", "device revoked");
        closeConnectionAndEnd({ client, context, connection, arcDeviceId, code: 1008, reason: "device revoked" });
        return;
      }
      if (arcDeviceId && !(await checkPaired(arcDeviceId))) {
        platformTokenLog().info({
          evt: PLATFORM_TOKEN_RENEW_REFUSED_EVT,
          conn: client?.connId,
          reason: "device-unpaired",
        });
        refuse(respond, "device-unpaired", "device unpaired");
        closeConnectionAndEnd({ client, context, connection, arcDeviceId, code: 1000, reason: "device unpaired" });
        return;
      }
      if (!deps.signIn(claims)) {
        refuse(respond, "account-refused", "platform token refused");
        return;
      }
      connection.renew(claims.expiresAtMs);
      respond(true, { expiresAtMs: claims.expiresAtMs }, undefined);
    },
  };
}

function closeConnectionAndEnd(params: {
  client: GatewayClient | null;
  context: GatewayRequestContext | undefined;
  connection: PlatformTokenConnection;
  arcDeviceId: string | undefined;
  code: number;
  reason: string;
}): void {
  let closed = false;
  if (params.arcDeviceId && typeof params.context?.closeDeviceConnections === "function") {
    params.context.closeDeviceConnections(params.arcDeviceId, params.code, params.reason);
    closed = true;
  } else {
    const socket = (params.client as { socket?: { close?: (code?: number, reason?: string) => void } } | null)?.socket;
    if (typeof socket?.close === "function") {
      try {
        socket.close(params.code, params.reason);
      } catch {
        /* ignore */
      }
      closed = true;
    }
  }
  if (closed) {
    params.connection.end();
  }
}

function refuse(respond: RespondFn, reason: string, message: string, retryable = false): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message, { details: { reason }, retryable }));
}

export const authRenewHandlers: GatewayRequestHandlers = createAuthRenewHandlers();
