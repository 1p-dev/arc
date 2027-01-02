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
 * - `navigation`: tap opens the item (`/inbox/<itemId>` via `webPath`) or chat; does not open a fresh chat
 * - `testable`: true
 * - `canDeliverNow()`: true iff at least one phone is registered right now, or one is registered only for calls
 *   (`hasCallPhone`: notifications off). The router reads it before it knows the item, so an ordinary notice reaches
 *   `deliver` too and is turned away there, marked `notForThisChannel`, so that the route goes on without a failure
 *
 * `deliver` only queues onto `PushService`'s outbox and returns immediately.
 *
 * RINGING. An Urgent inbox item with its one-line reason, for a chat, that
 * the operator's mode in force routed here (`routedByOperatorMode`, which only
 * the router sets) also rings the phones like a phone call (`port.ring`,
 * `push/incoming-call.ts`). Nothing else rings: not Normal or Low, not a test
 * or a reply alert, not an explicit channel list, not a contact's item. When a
 * phone could be rung and none took the ring, the delivery fails, so the
 * router fails over (best one, one after another) as for any failed send; the
 * ordinary notification is queued all the same.
 */

import { PUSH_MAX_OPTION_BUTTONS } from "../push/notification.js";
import {
  isInboxEntryNotificationKind,
  normalizeUrgentReason,
  type NotificationChannel,
  type NotificationChannelCapabilities,
  type NotificationDeliveryInput,
  type NotificationDeliveryResult,
} from "./contract.js";

export const PHONE_NOTIFICATION_CHANNEL_ID = "push";

export type PhoneNotificationPort = {
  /** Whether a phone is registered right now, read without waiting. */
  hasPhone: () => boolean;
  /** Whether a phone is registered for calls only (its app keeps a call key), read without waiting. Left out: none. */
  hasCallPhone?: () => boolean;
  /** Queue the notification. Returns false when no phone was registered to take it. */
  notify: (input: NotificationDeliveryInput) => Promise<boolean>;
  /**
   * Ring the phones for an item `shouldRingPhone` passed. `no-phone`: no phone
   * here can take a call (none registered for calls), so only the ordinary
   * notification goes. Left out: this phone channel never rings.
   */
  ring?: (input: PhoneRingInput) => Promise<PhoneRingOutcome>;
};

/** What a ring is made of, once `shouldRingPhone` said yes. */
export type PhoneRingInput = {
  readonly itemId: string;
  readonly chatId: string;
  readonly reason: string;
  readonly senderAgentId?: string;
};

export type PhoneRingOutcome = { readonly rung: number; readonly phones: number } | "no-phone";

/**
 * Whether this delivery rings the phones: an Urgent inbox item (a question,
 * approval or notice, with its item id) carrying its one-line reason, raised
 * from a chat, that the operator's mode in force routed here. Anything else is
 * an ordinary notification.
 */
export function shouldRingPhone(input: NotificationDeliveryInput): PhoneRingInput | null {
  if (input.routedByOperatorMode !== true || input.level !== "urgent") {
    return null;
  }
  if (!isInboxEntryNotificationKind(input.kind)) {
    return null;
  }
  const reason = normalizeUrgentReason(input.reason);
  const itemId = input.itemId?.trim();
  const chatId = input.chatId?.trim();
  if (!reason || !itemId || !chatId) {
    return null;
  }
  return { itemId, chatId, reason, ...(input.senderAgentId ? { senderAgentId: input.senderAgentId } : {}) };
}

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
      return port.hasPhone() || port.hasCallPhone?.() === true
        ? { ok: true }
        : { ok: false, reason: "no_phone_registered" };
    },
    async deliver(input: NotificationDeliveryInput): Promise<NotificationDeliveryResult> {
      const ring = port.ring ? shouldRingPhone(input) : null;
      let rang: PhoneRingOutcome | null = null;
      if (ring && port.ring) {
        // A ring that throws is a ring nobody took; the notification still goes.
        rang = await port.ring(ring).catch(() => ({ rung: 0, phones: 0 }));
      }
      const queued = await port.notify(input);
      const rung = rang && rang !== "no-phone" ? rang.rung : undefined;
      if (rung === 0) {
        return { ok: false, error: "call_not_rung" };
      }
      // A phone that was rung is a delivery even when no ordinary notification could be queued (notifications off).
      if (queued || rung !== undefined) {
        return { ok: true };
      }
      // Nothing rang and no phone takes ordinary notifications: not a failure of the phone, an item not for it.
      const notForThisChannel = !ring && !port.hasPhone();
      return { ok: false, error: "no_phone_registered", ...(notForThisChannel ? { notForThisChannel } : {}) };
    },
  };
}
