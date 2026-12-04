import type { GatewayConfig } from "../config/types.gateway.js";
import type { DeviceIdentity } from "./device-identity.js";
import {
  type ApnsRelayConfig,
  type ApnsRelayConfigResolution,
  type PushRelaySendResult,
  readRelaySendResult,
  resolvePushRelayConfig,
  sendSignedRelayRequest,
} from "./push-apns.relay.js";

/**
 * Firebase Cloud Messaging through a relay.
 *
 * A hosted instance holds no Google key. It hands the relay the whole HTTP v1
 * `message` it would have sent itself, signed as the APNs relay sends are, and
 * the relay forwards it with the service account it holds. The relay is the
 * same idea as the APNs one and may be the same service: the path differs.
 */

/** The path a relayed FCM send is posted to, under the relay's base URL. */
export const FCM_RELAY_SEND_PATH = "/v1/push/fcm/send";

export function resolveFcmRelayConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  gatewayConfig?: GatewayConfig,
): ApnsRelayConfigResolution {
  return resolvePushRelayConfig({
    label: "FCM",
    baseUrlEnv: { name: "PLAYER_ONE_FCM_RELAY_BASE_URL", value: env.PLAYER_ONE_FCM_RELAY_BASE_URL },
    allowHttpEnv: { name: "PLAYER_ONE_FCM_RELAY_ALLOW_HTTP", value: env.PLAYER_ONE_FCM_RELAY_ALLOW_HTTP },
    timeoutEnvValue: env.PLAYER_ONE_FCM_RELAY_TIMEOUT_MS,
    baseUrlConfigPath: "gateway.push.fcm.relay.baseUrl",
    configured: gatewayConfig?.push?.fcm?.relay,
  });
}

/**
 * One relayed send. `message` is the HTTP v1 `message` object, token included,
 * exactly as a direct send posts it. `platformDeviceId` goes beside it as
 * `deviceId`, as on an APNs relay send (`sendApnsRelayTokenPush`).
 */
export async function sendFcmRelayPush(params: {
  relayConfig: ApnsRelayConfig;
  bearerToken?: string;
  platformDeviceId?: string;
  message: object;
  gatewayIdentity?: Pick<DeviceIdentity, "deviceId" | "privateKeyPem">;
  fetchImpl?: typeof fetch;
}): Promise<PushRelaySendResult> {
  const response = await sendSignedRelayRequest({
    relayConfig: params.relayConfig,
    path: FCM_RELAY_SEND_PATH,
    bearerToken: params.bearerToken, // secret-scan-ok: the caller's value passed on, no literal
    body: { ...(params.platformDeviceId ? { deviceId: params.platformDeviceId } : {}), message: params.message },
    gatewayIdentity: params.gatewayIdentity,
    fetchImpl: params.fetchImpl,
  });
  const messageName = response.body.messageName;
  return {
    ...readRelaySendResult(response),
    providerId: typeof messageName === "string" && messageName.trim() ? messageName.trim() : undefined,
  };
}
