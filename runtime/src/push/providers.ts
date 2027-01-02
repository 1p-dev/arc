import type { GatewayConfig } from "../config/types.gateway.js";
import type { DeviceIdentity } from "../infra/device-identity.js";
import { getPairedDevice, type PairedDevice } from "../infra/device-pairing.js";
import {
  type ApnsRequestSender,
  resolveApnsAuthConfigFromEnv,
  sendApnsNotification,
  shouldInvalidateApnsRegistration,
} from "../infra/push-apns.js";
import { resolveApnsRelayConfigFromEnv, sendApnsRelayTokenPush } from "../infra/push-apns.relay.js";
import type { PushProviderFamily } from "../infra/push-apps.js";
import {
  createFcmAccessTokenSource,
  isFcmTokenGone,
  resolveFcmServiceAccountFromEnv,
  sendFcmMessage,
} from "../infra/push-fcm.js";
import { resolveFcmRelayConfigFromEnv, sendFcmRelayPush } from "../infra/push-fcm.relay.js";
import { platformDeviceIdOf, type PushRegistration } from "../infra/push-registrations.js";
import type { ApnsPushMessage, BuiltPushMessage, FcmPushMessage } from "./notification.js";
import { createPushRelayTokenSourceFromEnv, type PushRelayTokenSource } from "./relay-token.js";

/**
 * The sender seam: one question, "send this to that phone", answered by APNs
 * or FCM, each either straight to the provider or through a relay.
 *
 * Which way is decided per send from the environment and the config, so a key
 * added later needs no restart of this module's own:
 *
 * - a provider credential in the environment sends direct (a self-hosted
 *   instance with its own Apple key or Firebase service account);
 * - otherwise a relay address sends through the relay (a hosted instance, which
 *   holds neither key);
 * - otherwise the family is not configured, and nothing is sent.
 *
 * APNs goes through the sender the paired nodes already use (`push-apns.ts`,
 * `push-apns.relay.ts`): the same key signing, the same connection, the same
 * relay signature. Nothing is forked.
 */

export type PushTransport = "direct" | "relay";

export type PushSendOutcome =
  | { ok: true; transport: PushTransport; providerId?: string }
  | {
      ok: false;
      transport: PushTransport;
      status: number;
      reason?: string;
      /** The provider says the token is gone for good: the registration is to be dropped. */
      gone: boolean;
    };

/**
 * What a send needs of a token's row: a phone's own registration, a Live
 * Activity's, or a VoIP token's with the relay device id of the same phone's
 * own registration. `platformDeviceId` rides along so a relayed send names the
 * phone's platform device and the relay can refuse one the platform ended.
 */
export type PushSendTarget = Pick<
  PushRegistration,
  "deviceId" | "token" | "kind" | "appId" | "updatedAtMs" | "platformDeviceId"
>;

export type PushSender = {
  transport: PushTransport;
  send: (registration: PushSendTarget, message: BuiltPushMessage) => Promise<PushSendOutcome>;
};

export type PushSenderResolution = { ok: true; value: PushSender } | { ok: false; error: string };

export type PushProviders = {
  /** The sender for a family right now, or why there is none. */
  resolve: (family: PushProviderFamily) => Promise<PushSenderResolution>;
};

export type PushProvidersDeps = {
  env?: NodeJS.ProcessEnv;
  loadGatewayConfig?: () => GatewayConfig | undefined;
  /** Test seams: the APNs HTTP/2 request, every fetch (FCM, Google's token endpoint, both relays), the clock. */
  apnsRequestSender?: ApnsRequestSender;
  fetchImpl?: typeof fetch;
  now?: () => number;
  gatewayIdentity?: Pick<DeviceIdentity, "deviceId" | "privateKeyPem">;
  /** The relays' bearer (`relay-token.ts`); by default the instance's own token for the audience `push`. */
  relayToken?: PushRelayTokenSource;
  /** Look up the target device's pairing record at send time (`device-pairing.ts`). */
  getPairedDevice?: (deviceId: string) => Promise<Pick<PairedDevice, "platformSignIn" | "signInMethod"> | null>;
};

/** Apple's reason for a token that is gone, which a relay may pass on with a status of its own. */
const APNS_GONE_REASON = "Unregistered";
/** Apple's suffix on the app id for a PushKit VoIP push. */
export const APNS_VOIP_TOPIC_SUFFIX = ".voip";
/** Apple's suffix on the app id for a Live Activity's push. */
export const APNS_LIVE_ACTIVITY_TOPIC_SUFFIX = ".push-type.liveactivity";

/**
 * The platform relay's own refusals of a phone, answered with HTTP 410: the
 * platform ended the device (`device-ended`), its person may no longer use
 * this instance (`no-access`), or the platform does not know the device
 * (`unknown-device`). Never a provider's words. They refuse the send without
 * dropping the registration, so a phone that signs in again keeps getting
 * notifications without registering again.
 */
export const PUSH_RELAY_DEVICE_REFUSALS: ReadonlySet<string> = new Set(["device-ended", "no-access", "unknown-device"]);

function isRelayDeviceRefusal(transport: PushTransport, result: { status: number; reason?: string }): boolean {
  return transport === "relay" && result.status === 410 && PUSH_RELAY_DEVICE_REFUSALS.has(result.reason ?? "");
}

/**
 * Resolve the platform device to name on a relayed send from the pairing record
 * at send time, so existing registrations are covered and the record wins when
 * it disagrees with the registration. A paired record whose sign-in method is no
 * longer `platform-token` names no platform device; when no pairing record is
 * present, the registration's own value is kept.
 */
async function resolveRelayedPlatformDeviceId(
  registration: PushSendTarget,
  readPairedDevice: (deviceId: string) => Promise<Pick<PairedDevice, "platformSignIn" | "signInMethod"> | null>,
): Promise<string | undefined> {
  const paired = await readPairedDevice(registration.deviceId);
  if (paired !== null) {
    if (paired.signInMethod && paired.signInMethod !== "platform-token") {
      return undefined;
    }
    return platformDeviceIdOf(paired.platformSignIn?.deviceId);
  }
  return platformDeviceIdOf(registration.platformDeviceId);
}

function apnsMessage(message: BuiltPushMessage): ApnsPushMessage {
  if (message.family !== "apns") {
    throw new Error("an APNs token was handed an FCM message");
  }
  return message;
}

function fcmMessage(message: BuiltPushMessage): FcmPushMessage {
  if (message.family !== "fcm") {
    throw new Error("an FCM token was handed an APNs message");
  }
  return message;
}

/** The topic a push goes on: the app id, with Apple's suffix for a VoIP or Live Activity push. */
export function apnsTopicFor(appId: string, message: Pick<ApnsPushMessage, "pushType">): string {
  if (message.pushType === "voip") {
    return `${appId}${APNS_VOIP_TOPIC_SUFFIX}`;
  }
  if (message.pushType === "liveactivity") {
    return `${appId}${APNS_LIVE_ACTIVITY_TOPIC_SUFFIX}`;
  }
  return appId;
}

function apnsOutcome(
  transport: PushTransport,
  result: { ok: boolean; status: number; reason?: string },
  providerId: string | undefined,
): PushSendOutcome {
  if (result.ok) {
    return { ok: true, transport, providerId };
  }
  // `shouldInvalidateApnsRegistration` treats any 410 as gone, so exclude the relay's device refusals first.
  const gone =
    !isRelayDeviceRefusal(transport, result) &&
    (shouldInvalidateApnsRegistration(result) || result.reason === APNS_GONE_REASON);
  return { ok: false, transport, status: result.status, reason: result.reason, gone };
}

function fcmOutcome(
  transport: PushTransport,
  result: { ok: boolean; status: number; reason?: string },
  providerId: string | undefined,
): PushSendOutcome {
  return result.ok
    ? { ok: true, transport, providerId }
    : {
        ok: false,
        transport,
        status: result.status,
        reason: result.reason,
        gone: !isRelayDeviceRefusal(transport, result) && isFcmTokenGone(result),
      };
}

export function createPushProviders(deps: PushProvidersDeps = {}): PushProviders {
  const env = deps.env ?? process.env;
  const gatewayConfig = () => deps.loadGatewayConfig?.();
  const fcmAccessToken = createFcmAccessTokenSource({ fetchImpl: deps.fetchImpl, now: deps.now }); // secret-scan-ok: the caller's value passed on, no literal
  const relayToken =
    deps.relayToken ?? createPushRelayTokenSourceFromEnv(env, { fetchImpl: deps.fetchImpl, now: deps.now }); // secret-scan-ok: the caller's value passed on, no literal
  const readPairedDevice = deps.getPairedDevice ?? ((deviceId: string) => getPairedDevice(deviceId));

  const resolveApns = async (): Promise<PushSenderResolution> => {
    const auth = await resolveApnsAuthConfigFromEnv(env);
    if (auth.ok) {
      return {
        ok: true,
        value: {
          transport: "direct",
          send: async (registration, message) => {
            const built = apnsMessage(message);
            const { payload, collapseId, expiresAtSec } = built;
            const result = await sendApnsNotification({
              auth: auth.value,
              registration: {
                nodeId: registration.deviceId,
                transport: "direct",
                token: registration.token, // secret-scan-ok: the caller's value passed on, no literal
                topic: apnsTopicFor(registration.appId, built),
                environment: registration.kind === "apns-sandbox" ? "sandbox" : "production",
                updatedAtMs: registration.updatedAtMs,
              },
              payload,
              delivery: { ...(collapseId ? { collapseId } : {}), expiresAtSec },
              requestSender: deps.apnsRequestSender,
              pushType: built.pushType ?? "alert",
              priority: built.priority ?? "10",
            });
            return apnsOutcome("direct", result, result.apnsId);
          },
        },
      };
    }
    const relay = resolveApnsRelayConfigFromEnv(env, gatewayConfig());
    if (!relay.ok) {
      return { ok: false, error: `${auth.error}; ${relay.error}` };
    }
    return {
      ok: true,
      value: {
        transport: "relay",
        send: async (registration, message) => {
          const built = apnsMessage(message);
          const { payload, collapseId, expiresAtSec } = built;
          const result = await sendApnsRelayTokenPush({
            relayConfig: relay.value,
            bearerToken: await relayToken(), // secret-scan-ok: the caller's value passed on, no literal
            platformDeviceId: await resolveRelayedPlatformDeviceId(registration, readPairedDevice),
            token: registration.token, // secret-scan-ok: the caller's value passed on, no literal
            topic: apnsTopicFor(registration.appId, built),
            environment: registration.kind === "apns-sandbox" ? "sandbox" : "production",
            pushType: built.pushType ?? "alert",
            priority: built.priority ?? "10",
            payload,
            collapseId,
            expiresAtSec,
            gatewayIdentity: deps.gatewayIdentity,
            fetchImpl: deps.fetchImpl,
          });
          return apnsOutcome("relay", result, result.providerId);
        },
      },
    };
  };

  const resolveFcm = async (): Promise<PushSenderResolution> => {
    const account = await resolveFcmServiceAccountFromEnv(env);
    if (account.ok) {
      return {
        ok: true,
        value: {
          transport: "direct",
          send: async (_registration, message) => {
            const result = await sendFcmMessage({
              account: account.value,
              accessToken: await fcmAccessToken(account.value),
              message: fcmMessage(message).message,
              fetchImpl: deps.fetchImpl,
            });
            return fcmOutcome("direct", result, result.messageName);
          },
        },
      };
    }
    const relay = resolveFcmRelayConfigFromEnv(env, gatewayConfig());
    if (!relay.ok) {
      return { ok: false, error: `${account.error}; ${relay.error}` };
    }
    return {
      ok: true,
      value: {
        transport: "relay",
        send: async (registration, message) => {
          const result = await sendFcmRelayPush({
            relayConfig: relay.value,
            bearerToken: await relayToken(), // secret-scan-ok: the caller's value passed on, no literal
            platformDeviceId: await resolveRelayedPlatformDeviceId(registration, readPairedDevice),
            message: fcmMessage(message).message,
            gatewayIdentity: deps.gatewayIdentity,
            fetchImpl: deps.fetchImpl,
          });
          return fcmOutcome("relay", result, result.providerId);
        },
      },
    };
  };

  return { resolve: async (family) => (family === "apns" ? await resolveApns() : await resolveFcm()) };
}
