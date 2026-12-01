/**
 * The phone (Sidekick Mobile iOS/Android) as a notification channel (D11, N-04).
 *
 * Meets `NotificationChannel` directly, replacing the old `adapters/push.ts`
 * `OperatorChannelReturnAdapter.deliver` escape hatch. Declares all seven D11
 * capabilities:
 * - `addressing`: self-registered devices (`push.register`)
 * - `payload`: pointer-only by default; short preview only when both the phone
 *   registration and the instance (`gateway.push.allowPreviews`) opt in
 * - `answering`: answered by opening the item (`operator.respondToRequest`),
 *   with inline banner buttons for up to 3 options when previews are allowed
 * - `canUpdate`: false
 * - `navigation`: tap opens the item or chat; does not open a fresh chat
 * - `testable`: true
 * - `canDeliverNow()`: true iff at least one phone is registered right now
 *
 * `deliver` only queues onto `PushService`'s outbox and returns immediately.
 */

import { PUSH_MAX_OPTION_BUTTONS } from "../push/notification.js";
import type {
  NotificationChannel,
  NotificationChannelCapabilities,
  NotificationDeliveryInput,
  NotificationDeliveryResult,
} from "./contract.js";

export const PHONE_NOTIFICATION_CHANNEL_ID = "push";

export type PhoneNotificationPort = {
  /** Whether a phone is registered right now, read without waiting. */
  hasPhone: () => boolean;
  /** Queue the notification. Returns false when no phone was registered to take it. */
  notify: (input: NotificationDeliveryInput) => Promise<boolean>;
};

const PHONE_CAPABILITIES: NotificationChannelCapabilities = {
  id: PHONE_NOTIFICATION_CHANNEL_ID,
  label: "Phone",
  description: "Push notifications on paired Sidekick iOS and Android phones.",
  addressing: { kind: "self-registered", unit: "device" },
  payload: { content: "pointer-or-preview", markdown: false },
  answering: {
    modes: ["open-item", "buttons"],
    maxOptionButtons: PUSH_MAX_OPTION_BUTTONS,
    buttonDispatch: "gateway-rpc",
  },
  canUpdate: false,
  navigation: { openItem: true, openChat: true, openFreshChat: false },
  testable: true,
};

/** Build the phone `NotificationChannel` over an injected `PhoneNotificationPort`. */
export function createPhoneNotificationChannel(port: PhoneNotificationPort): NotificationChannel {
  return {
    id: PHONE_NOTIFICATION_CHANNEL_ID,
    declare(): NotificationChannelCapabilities {
      return PHONE_CAPABILITIES;
    },
    canDeliverNow() {
      return port.hasPhone() ? { ok: true } : { ok: false, reason: "no_phone_registered" };
    },
    async deliver(input: NotificationDeliveryInput): Promise<NotificationDeliveryResult> {
      const queued = await port.notify(input);
      return queued ? { ok: true } : { ok: false, error: "no_phone_registered" };
    },
  };
}
