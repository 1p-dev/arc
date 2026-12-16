import { createHmac } from "node:crypto";
import type { PushRegistration } from "../infra/push-registrations.js";
import {
  inboxEntryWebPath,
  isInboxEntryNotificationKind,
  type NotificationKind,
  type NotificationLevel,
} from "../notifications/contract.js";
import { stripMarkdown } from "../shared/text/strip-markdown.js";

/**
 * What a phone notification says, and the two wire shapes it is sent in.
 *
 * Pure: a notification, a registration and three facts about the instance go
 * in, an APNs payload or an FCM message comes out. Nothing here sends.
 *
 * PRIVACY IS THE DEFAULT. A notification passes through Apple's or Google's
 * servers, so unless both the person (the registration's `preview`) and the
 * instance (`gateway.push.allowPreviews`) said otherwise it carries no message
 * text at all: the title is who it is from and the body is a fixed line. With
 * both, the body is the first line of the reply or the request, cut short.
 * Tool output and cards never reach a preview: a caller hands in the reply's
 * own prose or a request's question, and nothing else.
 *
 * NOR DOES THE CHAT'S KEY. A session key can name a contact (a channel chat's
 * key carries a phone number or a handle), so no field of a notification
 * carries it, the APNs thread and the collapse ids included. The payload names
 * the chat by `chatRef`, a keyed digest of the key under the registration's own
 * `refKey`, which the phone was handed when it registered and Apple, Google and
 * the relay never see. The phone works out the same digest for the chats it
 * knows and matches (`pushChatRef`).
 */

export type PushNotificationKind = NotificationKind;

export type ApnsInterruptionLevel = "time-sensitive" | "active" | "passive";

export type PushNotification = {
  kind: PushNotificationKind;
  /** Who it is from: the agent's name. */
  title: string;
  /** The chat a tap opens: its session key. Never sent as it is: the payload carries `chatRef`. */
  chatId?: string;
  /** The operator request a tap opens. */
  requestId?: string;
  /** Inbox item id (same value as `requestId` on `question`, `approval`, `notice`, `info`; absent on `reply` and `test`). */
  itemId?: string;
  /** Web path that opens this inbox entry in Live arc (`/apps/arc/arc-live?entry=<itemId>`). Absent on `reply` and `test`. */
  webPath?: string;
  /** Priority level (`urgent`, `normal`, `low`). */
  level?: NotificationLevel;
  /** One-line Urgent reason; privacy-gated identically to `previewSource` and `options`. */
  reason?: string;
  /** The text a preview may quote the first line of. Left out when nothing may be quoted. */
  previewSource?: string;
  /** How many chats hold something unread, when the instance knows. */
  badge?: number;
  /**
   * What kind of answer a question or approval wants, so the phone can offer
   * it on the notification itself: a button per option for a choice of three
   * or fewer, otherwise the app opens at the item. Only for `question` and
   * `approval`.
   */
  request?: PushRequestShape;
};

export type PushRequestShape =
  | { kind: "choice"; /** The options' own words, as the question offers them. */ options: string[] }
  | { kind: "text" };

/** The most options a notification offers as buttons. The phone apps count the same way. */
export const PUSH_MAX_OPTION_BUTTONS = 3;

/** The body when no preview is allowed. English, as the rest of the runtime's own lines are. */
export const PUSH_FIXED_BODY: Record<PushNotificationKind, string> = {
  question: "Needs your answer",
  approval: "Needs your approval",
  notice: "New notice",
  info: "New notice",
  reply: "New message",
  test: "Test notification",
};

/** Android's notification channels, which Sidekick Mobile creates under these ids (build 10+). */
export const ANDROID_CHANNEL_URGENT = "urgent";
export const ANDROID_CHANNEL_REQUESTS = "requests";
export const ANDROID_CHANNEL_NOTICES = "notices";
export const ANDROID_CHANNEL_MESSAGES = "messages";

export type AndroidPushChannelId =
  | typeof ANDROID_CHANNEL_URGENT
  | typeof ANDROID_CHANNEL_REQUESTS
  | typeof ANDROID_CHANNEL_NOTICES
  | typeof ANDROID_CHANNEL_MESSAGES;

function isAskKind(kind: PushNotificationKind): boolean {
  return kind === "question" || kind === "approval";
}

export const PUSH_PREVIEW_MAX_CHARS = 140;
/** How long Apple and Google keep a notification for a phone that is off. */
export const PUSH_TIME_TO_LIVE_SEC = 24 * 60 * 60;

/** A line that opens or closes a code block. */
const FENCE_LINE = /^\s*(```|~~~)/;

/** The text with its code blocks taken out: code is not a line a person reads in a notification. */
function withoutCodeBlocks(text: string): string {
  const kept: string[] = [];
  let openFence: string | null = null;
  for (const line of text.split("\n")) {
    const fence = FENCE_LINE.exec(line)?.[1];
    if (fence) {
      openFence = openFence === null ? fence : openFence === fence ? null : openFence;
    } else if (openFence === null) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

/** The first line of a text as plain words, cut to the preview length; empty when there is none. */
export function previewLine(text: string): string {
  const firstLine =
    stripMarkdown(withoutCodeBlocks(text))
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .find((line) => line.length > 0) ?? "";
  const chars = Array.from(firstLine);
  return chars.length > PUSH_PREVIEW_MAX_CHARS
    ? `${chars
        .slice(0, PUSH_PREVIEW_MAX_CHARS - 1)
        .join("")
        .trimEnd()}…`
    : firstLine;
}

export type PushInstanceFacts = {
  /** This instance's public origin, which tells the app which instance to open. Absent when none is configured. */
  instanceOrigin?: string;
  /** `gateway.push.allowPreviews`. */
  allowPreviews: boolean;
  nowMs: number;
};

/** The body this registration is sent: the first line when both sides allow it, else the fixed line. */
export function pushBodyFor(
  notification: PushNotification,
  registration: Pick<PushRegistration, "preview">,
  facts: Pick<PushInstanceFacts, "allowPreviews">,
): string {
  const fixed = PUSH_FIXED_BODY[notification.kind];
  if (!previewAllowed(registration, facts) || !notification.previewSource) {
    return fixed;
  }
  return previewLine(notification.previewSource) || fixed;
}

/** How many base64url characters of the digest `chatRef` keeps: 132 bits, past any guessing. */
export const PUSH_CHAT_REF_CHARS = 22;

/**
 * The chat's name in a notification: HMAC-SHA256 of the session key's UTF-8
 * bytes under the registration's `refKey` (32 bytes, base64url, as
 * `push.register` answers it), base64url without padding, its first 22
 * characters. Stable for a chat and a registration, so the phone can match it
 * against the chats it knows; it says nothing about the key to anyone without
 * the phone's `refKey`, a guessable key (a phone number) included.
 */
export function pushChatRef(refKey: string, sessionKey: string): string {
  return createHmac("sha256", Buffer.from(refKey, "base64url"))
    .update(sessionKey, "utf8")
    .digest("base64url")
    .slice(0, PUSH_CHAT_REF_CHARS);
}

/**
 * The id a later notification replaces an earlier one by: one per chat for
 * replies, one per request. A keyed digest, under the registration's `refKey`
 * as `chatRef` is: a session key can be longer than the 64 bytes
 * `apns-collapse-id` allows, and must not be shown to Apple or Google, even as
 * a plain hash anyone could match a guessed key against.
 */
export function pushCollapseId(notification: PushNotification, refKey: string): string {
  const subject =
    notification.kind === "reply"
      ? `chat:${notification.chatId ?? ""}`
      : `${notification.kind}:${notification.requestId ?? notification.itemId ?? notification.chatId ?? ""}`;
  return createHmac("sha256", Buffer.from(refKey, "base64url")).update(subject, "utf8").digest("hex").slice(0, 32);
}

/**
 * The APNs `interruption-level` derived from the notification's level.
 * Missing levels (e.g. `push.selfTest`) default to `"active"`, matching iOS
 * and Sidekick Mobile's own default.
 */
export function pushApnsInterruptionLevel(level?: NotificationLevel): ApnsInterruptionLevel {
  if (level === "urgent") {
    return "time-sensitive";
  }
  if (level === "low") {
    return "passive";
  }
  return "active";
}

/**
 * The Android `channel_id` derived from the notification's level and kind:
 * `urgent` for any urgent notification; otherwise `requests` for `question`
 * and `approval`, `notices` for `notice`, and `messages` for `reply` and `test`.
 */
export function pushAndroidChannelId(notification: Pick<PushNotification, "kind" | "level">): AndroidPushChannelId {
  if (notification.level === "urgent") {
    return ANDROID_CHANNEL_URGENT;
  }
  if (isAskKind(notification.kind)) {
    return ANDROID_CHANNEL_REQUESTS;
  }
  if (notification.kind === "notice" || notification.kind === "info") {
    return ANDROID_CHANNEL_NOTICES;
  }
  return ANDROID_CHANNEL_MESSAGES;
}

/**
 * The iOS notification category, which decides the buttons on the banner. The
 * phone registers the same names: `reply` (Reply), `question` (Open),
 * `approval` (Approve / Deny), `notice` (no buttons), and `request.op:<itemId>`
 * for a choice `question`/`approval` of three or fewer options when previews
 * are allowed. A `test` notification omits the category.
 */
export function pushApnsCategory(notification: PushNotification, optionsAllowed = true): string | undefined {
  if (notification.kind === "test") {
    return undefined;
  }
  if (notification.kind === "reply" || notification.kind === "notice" || notification.kind === "info") {
    return notification.kind;
  }
  const itemId = notification.itemId ?? notification.requestId;
  const options = optionsAllowed && notification.request?.kind === "choice" ? notification.request.options : [];
  return itemId && options.length > 0 && options.length <= PUSH_MAX_OPTION_BUTTONS
    ? `request.op:${itemId}`
    : notification.kind;
}

/**
 * Whether a choice's options may ride in the payload. They are the question's
 * own words, so they pass Apple's, Google's and the relay's servers only when
 * a preview may (see `pushBodyFor`); otherwise the banner just opens the app.
 */
function optionsAllowed(
  registration: Pick<PushRegistration, "preview">,
  facts: Pick<PushInstanceFacts, "allowPreviews">,
): boolean {
  return previewAllowed(registration, facts);
}

/**
 * Whether a push to this token may carry the agent's or the person's words:
 * the token asked for previews and the instance allows them. The one rule for
 * every push, a run's status on the phone (`live-activity.ts`) included.
 */
export function previewAllowed(
  registration: Pick<PushRegistration, "preview">,
  facts: Pick<PushInstanceFacts, "allowPreviews">,
): boolean {
  return facts.allowPreviews && registration.preview;
}

/**
 * The fields a tap or a button needs, as both wire shapes carry them. Every
 * value is a string (FCM requires it), so the options are a JSON list in a
 * string; the phones read either form.
 */
function customFields(
  notification: PushNotification,
  registration: Pick<PushRegistration, "preview" | "refKey">,
  facts: PushInstanceFacts,
): Record<string, string> {
  const request = isAskKind(notification.kind) ? notification.request : undefined;
  const allowPreview = optionsAllowed(registration, facts);
  const reasonLine =
    notification.level === "urgent" && notification.reason && allowPreview ? previewLine(notification.reason) : "";
  const entryItemId = isInboxEntryNotificationKind(notification.kind)
    ? (notification.itemId ?? notification.requestId)?.trim() || undefined
    : undefined;
  const webPath =
    (isInboxEntryNotificationKind(notification.kind) ? notification.webPath?.trim() : undefined) ||
    (entryItemId ? inboxEntryWebPath(entryItemId) : undefined);
  return {
    ...(facts.instanceOrigin ? { instance: facts.instanceOrigin } : {}),
    ...(notification.chatId ? { chatRef: pushChatRef(registration.refKey, notification.chatId) } : {}),
    ...(notification.requestId ? { requestId: notification.requestId } : {}),
    ...(notification.itemId ? { itemId: notification.itemId } : {}),
    ...(webPath ? { webPath } : {}),
    kind: notification.kind,
    ...(notification.level ? { level: notification.level } : {}),
    ...(reasonLine ? { reason: reasonLine } : {}),
    ...(request ? { requestKind: request.kind } : {}),
    ...(request?.kind === "choice" && allowPreview ? { options: JSON.stringify(request.options) } : {}),
  };
}

export type ApnsPushMessage = {
  family: "apns";
  payload: Record<string, unknown>;
  collapseId?: string;
  expiresAtSec: number;
  /** `alert` when left out. A Live Activity (`live-activity.ts`) is `liveactivity`; an incoming call (`incoming-call.ts`) is `voip`, each on its own topic. */
  pushType?: "alert" | "liveactivity" | "voip";
  /** 10 when left out. */
  priority?: "10" | "5";
};

export type FcmPushMessage = {
  family: "fcm";
  /** The HTTP v1 `message` object, token included. */
  message: Record<string, unknown>;
};

export type BuiltPushMessage = ApnsPushMessage | FcmPushMessage;

export function buildApnsPushMessage(
  notification: PushNotification,
  registration: Pick<PushRegistration, "preview" | "refKey">,
  facts: PushInstanceFacts,
): ApnsPushMessage {
  const collapseId = pushCollapseId(notification, registration.refKey);
  const category = pushApnsCategory(notification, optionsAllowed(registration, facts));
  return {
    family: "apns",
    payload: {
      aps: {
        alert: { title: notification.title, body: pushBodyFor(notification, registration, facts) },
        sound: "default",
        "interruption-level": pushApnsInterruptionLevel(notification.level),
        ...(category ? { category } : {}),
        // The chat groups its notifications; a request from no chat groups with the other requests.
        "thread-id": notification.chatId
          ? pushChatRef(registration.refKey, notification.chatId)
          : ANDROID_CHANNEL_REQUESTS,
        ...(typeof notification.badge === "number" ? { badge: notification.badge } : {}),
        // Wakes the app for a moment in the background as the banner shows, so its
        // home and lock screen widgets catch up while it is closed. No words ride on it.
        "content-available": 1,
      },
      ...customFields(notification, registration, facts),
    },
    collapseId,
    expiresAtSec: Math.floor(facts.nowMs / 1000) + PUSH_TIME_TO_LIVE_SEC,
  };
}

export function buildFcmPushMessage(
  notification: PushNotification,
  registration: Pick<PushRegistration, "preview" | "token" | "refKey">,
  facts: PushInstanceFacts,
): FcmPushMessage {
  const collapseId = pushCollapseId(notification, registration.refKey);
  return {
    family: "fcm",
    message: {
      token: registration.token, // secret-scan-ok: the caller's value passed on, no literal
      notification: { title: notification.title, body: pushBodyFor(notification, registration, facts) },
      data: customFields(notification, registration, facts),
      android: {
        collapse_key: collapseId,
        priority: "HIGH",
        ttl: `${PUSH_TIME_TO_LIVE_SEC}s`,
        notification: {
          channel_id: pushAndroidChannelId(notification),
          tag: collapseId,
        },
      },
    },
  };
}
