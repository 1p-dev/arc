import { companionKeyUserIdForDevice } from "../../infra/companion-keys.js";
import { getPairedDevice } from "../../infra/device-pairing.js";
import { checkPushToken, isPushAppId, isPushKind, PUSH_APPS, pushAppTakesKind } from "../../infra/push-apps.js";
import { registerLiveActivityToken } from "../../infra/push-live-activities.js";
import {
  registerPushToken,
  registerVoipTokenWithRefKey,
  setApnsPreviewForDevice,
  unregisterPushToken,
} from "../../infra/push-registrations.js";
import { registerVoipToken, setVoipPreviewForDevice, unregisterVoipToken } from "../../infra/push-voip-tokens.js";
import { type IncomingCalls, peekProcessIncomingCalls } from "../../push/incoming-call.js";
import { peekProcessPushService } from "../../push/process.js";
import type { PushService } from "../../push/service.js";
import { peekProcessPlayerOneAuthService } from "../player-one-auth-process.js";
import {
  ErrorCodes,
  errorShape,
  validatePushDeclineCallParams,
  validatePushRegisterParams,
  validatePushSelfTestParams,
  validatePushUnregisterParams,
} from "../protocol/index.js";
import { respondInvalidParams, respondUnavailableOnThrow } from "./nodes.helpers.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";

/**
 * `push.register`, `push.unregister` and `push.selfTest`: a Sidekick phone app
 * registering its own notification token, taking it back, and asking for a
 * test notification.
 *
 * THE SUBJECT IS ALWAYS THE CALLER'S OWN DEVICE. None of the three takes a
 * device id: the token is bound to the paired device the connection signed in
 * as, so an operator connection can register, drop and test its own phone and
 * nobody else's. A connection with no paired device (a bare token, the CLI)
 * has nothing to bind a token to and is refused.
 *
 * With `voip` the token is the iPhone's PushKit VoIP token, for incoming calls
 * (`infra/push-voip-tokens.ts`): kept apart, so a reply is never sent to it,
 * and taken back by the same `push.unregister`. An iPhone has one preview
 * choice: registering either of its tokens sets it on the other too. With `callKey` as well, the app says it keeps the
 * answer's `refKey`, so the call needs no registration of the phone's own to name its chat by (`incoming-call.ts`).
 * `push.declineCall` is the calls' own (`push/incoming-call.ts`): a phone the
 * call rang saying the person did not take it. Nothing here rings: only an
 * Urgent item the operator's mode routes to the phone channel does
 * (`notifications/phone.ts`).
 *
 * With `liveActivity` the token is a Live Activity's on an iPhone, not the
 * phone's own (`infra/push-live-activities.ts`): kept apart, so a reply is
 * never sent to it, and taken back by the same `push.unregister`.
 *
 * Registering succeeds whether or not this instance can send: a phone should
 * not be told to try again because an Apple key is missing on the server. What
 * is configured is said once in the gateway's log at start (`push/service.ts`).
 */

export type PushRegistrationHandlerDeps = {
  /** Is this device id paired here? */
  isPaired: (deviceId: string) => Promise<boolean>;
  /** The person signed in on the device: by its browser session, else by its renewal key. */
  userIdOf: (deviceId: string) => Promise<string | null>;
  register: typeof registerPushToken;
  registerLiveActivity: typeof registerLiveActivityToken;
  unregister: typeof unregisterPushToken;
  registerVoip: typeof registerVoipToken;
  /** A VoIP token whose app asked for the phone's key (`callKey`). */
  registerVoipWithKey: typeof registerVoipTokenWithRefKey;
  unregisterVoip: typeof unregisterVoipToken;
  /** Keep an iPhone's one preview choice on both its tokens. */
  setApnsPreview: typeof setApnsPreviewForDevice;
  setVoipPreview: typeof setVoipPreviewForDevice;
  pushService: () => PushService | null;
  incomingCalls: () => IncomingCalls | null;
};

const defaultDeps: PushRegistrationHandlerDeps = {
  isPaired: async (deviceId) => (await getPairedDevice(deviceId)) !== null,
  userIdOf: async (deviceId) =>
    peekProcessPlayerOneAuthService()?.getUserByDeviceId(deviceId)?.id ?? (await companionKeyUserIdForDevice(deviceId)),
  register: registerPushToken,
  registerLiveActivity: registerLiveActivityToken,
  unregister: unregisterPushToken,
  registerVoip: registerVoipToken,
  registerVoipWithKey: registerVoipTokenWithRefKey,
  unregisterVoip: unregisterVoipToken,
  setApnsPreview: setApnsPreviewForDevice,
  setVoipPreview: setVoipPreviewForDevice,
  pushService: peekProcessPushService,
  incomingCalls: peekProcessIncomingCalls,
};

function refuse(respond: RespondFn, message: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

/** The calling connection's own paired device, or a refusal already sent. */
async function callerDevice(
  client: GatewayClient | null,
  respond: RespondFn,
  deps: PushRegistrationHandlerDeps,
): Promise<string | null> {
  const deviceId = client?.connect?.device?.id?.trim() ?? "";
  if (!deviceId || !(await deps.isPaired(deviceId))) {
    refuse(respond, "this connection is not a paired device, so it has no phone to register");
    return null;
  }
  return deviceId;
}

export function createPushRegistrationHandlers(
  deps: PushRegistrationHandlerDeps = defaultDeps,
): GatewayRequestHandlers {
  return {
    "push.register": async ({ params, respond, client, context }) => {
      if (!validatePushRegisterParams(params)) {
        respondInvalidParams({ respond, method: "push.register", validator: validatePushRegisterParams });
        return;
      }
      const { kind, appId } = params;
      // The schema's enums already said so; these narrow the types and keep the rule beside its table.
      if (!isPushKind(kind) || !isPushAppId(appId)) {
        refuse(respond, "unknown kind or appId");
        return;
      }
      if (!pushAppTakesKind(appId, kind)) {
        refuse(respond, `${PUSH_APPS[appId].name} (${appId}) does not take a ${kind} token`);
        return;
      }
      const token = checkPushToken(kind, params.token); // secret-scan-ok: the caller's value passed on, no literal
      if (!token.ok) {
        refuse(respond, token.error);
        return;
      }
      const liveActivity = params.liveActivity;
      if (params.voip === true && liveActivity) {
        refuse(respond, "a token cannot be both a VoIP token and a Live Activity token");
        return;
      }
      if (params.callKey !== undefined && params.voip !== true) {
        refuse(respond, "callKey goes only with a VoIP token");
        return;
      }
      if (params.voip === true && kind === "fcm") {
        refuse(respond, "a VoIP token is an APNs token");
        return;
      }
      if (liveActivity && kind === "fcm") {
        refuse(respond, "a Live Activity token is an APNs token");
        return;
      }
      await respondUnavailableOnThrow(respond, async () => {
        const deviceId = await callerDevice(client, respond, deps);
        if (!deviceId) {
          return;
        }
        if (params.voip === true && kind !== "fcm") {
          const register = params.callKey === true ? deps.registerVoipWithKey : deps.registerVoip;
          const row = await register({
            deviceId,
            // As for the phone's own registration below: a phone signed in to the platform names its person itself.
            userId: client?.internal?.platformToken?.subject ?? (await deps.userIdOf(deviceId)),
            token: token.token,
            kind,
            appId,
            preview: params.preview,
          });
          // The phone's own APNs registration takes the same preview choice.
          await deps.setApnsPreview({ deviceId, appId, preview: row.preview });
          // Never the token.
          context.logGateway.info(
            `voip token registered device=${deviceId} kind=${kind} preview=${row.preview ? "yes" : "no"}`,
          );
          // The key only for an app that said it keeps it.
          respond(true, { registered: true, ...(row.refKey ? { refKey: row.refKey } : {}) }, undefined);
          return;
        }
        if (liveActivity && kind !== "fcm") {
          const row = await deps.registerLiveActivity({
            deviceId,
            // As for the phone's own registration below: a phone signed in to the platform names its person itself.
            userId: client?.internal?.platformToken?.subject ?? (await deps.userIdOf(deviceId)),
            token: token.token,
            kind,
            appId,
            ...(liveActivity.chatId ? { chatId: liveActivity.chatId } : {}),
            ...(liveActivity.accountId ? { accountId: liveActivity.accountId } : {}),
            preview: params.preview,
            ...(params.platformDeviceId ? { platformDeviceId: params.platformDeviceId } : {}),
          });
          // Never the token, and never the chat: its key can carry a person's words.
          context.logGateway.info(
            `live activity token registered device=${deviceId} kind=${kind} ` +
              `for=${row.chatId ? "run" : "start"} preview=${row.preview ? "yes" : "no"}`,
          );
          // The key the activity's pushes name their chat under: the phone's own registration's when it has one.
          respond(true, { registered: true, refKey: row.refKey }, undefined);
          return;
        }
        const registration = await deps.register({
          deviceId,
          // A phone signed in to the platform names its person on the connection itself: the instance token's `sub`.
          userId: client?.internal?.platformToken?.subject ?? (await deps.userIdOf(deviceId)),
          token: token.token,
          kind,
          appId,
          deviceName: params.deviceName,
          locale: params.locale,
          preview: params.preview,
          platformDeviceId: params.platformDeviceId,
        });
        if (kind !== "fcm") {
          // The iPhone's VoIP token, if it has one, takes the same preview choice.
          await deps.setVoipPreview({ deviceId, appId, preview: registration.preview });
        }
        // Never the token: it is the address a notification is sent to.
        context.logGateway.info(
          `push token registered device=${deviceId} kind=${kind} appId=${appId} ` +
            `preview=${registration.preview ? "yes" : "no"} user=${registration.userId ? "known" : "unknown"}`,
        );
        // The key the phone works out a notification's `chatRef` with (`push/notification.ts`): its own, over its own socket.
        respond(true, { registered: true, refKey: registration.refKey }, undefined);
      });
    },

    "push.unregister": async ({ params, respond, client, context }) => {
      if (!validatePushUnregisterParams(params)) {
        respondInvalidParams({ respond, method: "push.unregister", validator: validatePushUnregisterParams });
        return;
      }
      await respondUnavailableOnThrow(respond, async () => {
        const deviceId = await callerDevice(client, respond, deps);
        if (!deviceId) {
          return;
        }
        const token = params.token.trim(); // secret-scan-ok: the caller's value passed on, no literal
        // An APNs token is stored lower-cased, and the caller does not say which kind it is dropping.
        const lower = token.toLowerCase(); // secret-scan-ok: the caller's value passed on, no literal
        // Every store, whatever one of them answered: a token is dropped wherever the device holds it.
        const own = await deps.unregister({ deviceId, token });
        const ownLower = token !== lower && (await deps.unregister({ deviceId, token: lower })); // secret-scan-ok: the caller's value passed on, no literal
        // A VoIP token is APNs, stored lower-cased.
        const voip = await deps.unregisterVoip({ deviceId, token: lower }); // secret-scan-ok: the caller's value passed on, no literal
        const unregistered = own || ownLower || voip;
        if (unregistered) {
          context.logGateway.info(`push token unregistered device=${deviceId}`);
        }
        respond(true, { unregistered }, undefined);
      });
    },

    "push.declineCall": async ({ params, respond, client }) => {
      if (!validatePushDeclineCallParams(params)) {
        respondInvalidParams({ respond, method: "push.declineCall", validator: validatePushDeclineCallParams });
        return;
      }
      await respondUnavailableOnThrow(respond, async () => {
        const deviceId = await callerDevice(client, respond, deps);
        if (!deviceId) {
          return;
        }
        const calls = deps.incomingCalls();
        const recorded = calls
          ? await calls.declined({
              chatId: params.chatId,
              callId: params.callId,
              missed: params.missed === true,
              deviceId,
            })
          : false;
        respond(true, { recorded }, undefined);
      });
    },

    "push.selfTest": async ({ params, respond, client }) => {
      if (!validatePushSelfTestParams(params)) {
        respondInvalidParams({ respond, method: "push.selfTest", validator: validatePushSelfTestParams });
        return;
      }
      await respondUnavailableOnThrow(respond, async () => {
        const deviceId = await callerDevice(client, respond, deps);
        if (!deviceId) {
          return;
        }
        const service = deps.pushService();
        if (!service) {
          respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "phone notifications are not running"));
          return;
        }
        respond(true, { results: await service.sendTest(deviceId) }, undefined);
      });
    },
  };
}

export const pushRegistrationHandlers: GatewayRequestHandlers = createPushRegistrationHandlers();
